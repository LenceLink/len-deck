import { execFile, type ChildProcess } from "node:child_process";
import { createLogger } from "../../logger.js";
import { killPidTree } from "../../process-utils.js";
import { spawnChild } from "../../spawn-child.js";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { resolveEngineCliLaunch } from "../../engine-cli.js";
import type {
	PromptAttachment,
	QuestionAnswer,
	QuickAskMessage,
	SlashCommandInfo,
	UiQuestion,
	UiQuestionOption,
} from "../../protocol.js";
import { quickAskAttachmentText } from "../../quick-ask-context.js";
import { BaseAgentDriver, type AgentCapabilities, type AgentEventSink, type AgentTurnMeta } from "../driver-base.js";
import { collectEnabledMcpServers, toAcpMcpServers } from "../engine-mcp.js";
import {
	maybeCleanupAfterAgyTurn,
	registerBillionContextDriver,
	resolveAgyProxyEnv,
} from "../../domains/billion-context-proxy.js";
import {
	isMagpieGatewayModelId,
	resolveAgyGeminiRoute,
	resolveAgyTranscriptPath,
} from "../../domains/agy-magpie-route.js";
import { extractHookSystemMessage } from "../../domains/hook-observer.js";
import { inferHookPhase } from "../hook-stream-anchor.js";
import { findLatestToolOutput, findLatestUnclosedGenericOutput, getAgyTranscriptPath } from "../agy-session-sync.js";
import { decodeInlineImage, describeCliAttachment } from "../../domains/attachments.js";
import {
	buildAgyPrompt,
	cleanAgyToolOutput,
	execAgySlashCommand,
	listAgyModels,
	probeAgy,
	stripAgyEnginePrefix,
	type AgyCompactResult,
	type AgyDriverOptions,
	type AgySlashCommandContext,
} from "./agy.js";

import {
	getEngineIdleTimeoutMs,
	touchPersistentEngine,
	unregisterPersistentEngine,
} from "../../domains/engine-idle-timeout.js";
import { ACP_EFFORT_LEVELS, AcpStdioRpc, extractAcpToolOutputText } from "../acp/index.js";
import type { AcpPendingRpcEntry } from "../acp/index.js";
import {
	AGY_QUICK_ASK_AGENT_NAME,
	buildAgyQuickAskPromptParts,
	ensureAgyQuickAskDir,
} from "../agy-quick-ask-prompt.js";

const execFileAsync = promisify(execFile);

const agyAcpLog = createLogger("driver-agy-acp");

/**
 * AGY ACP 权限模式：官方 3 项（default / acceptEdits->accept-edits / plan）
 * + 原生全跳过 bypassPermissions（带 --dangerously-skip-permissions，不做兜底放行，有请求则弹审批）
 * + 驱动层虚拟模式 autoPick（引擎走 default，驱动自动选 allow_once / allow，禁止选 allow_always）
 */
const AGY_PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "autoPick"] as const;
const AGY_DEFAULT_PERMISSION_MODE = "bypassPermissions";

function agyEngineModeFor(uiMode: string): string {
	if (uiMode === "acceptEdits") return "accept-edits";
	if (uiMode === "plan") return "plan";
	return "default";
}

function agyUsesSkipPermissions(uiMode: string): boolean {
	return uiMode === "bypassPermissions";
}

/** 仅匹配 allow_once 或通用 allow，禁止选择 allow_always 污染永久权限 */
function pickAgyAllowOnceOption(options: ReadonlyArray<AcpPermissionOption>): AcpPermissionOption | undefined {
	const isAllowOnceOrGeneric = (o: AcpPermissionOption) => {
		const key = String(o.kind || o.optionId || "");
		return !/reject|deny|allow_always/i.test(key) && /(?:^|_)allow(?:_|$)/i.test(key);
	};
	return (
		options.find((o) => /^allow_once$/i.test(String(o.kind || o.optionId || ""))) ?? options.find(isAllowOnceOrGeneric)
	);
}

// pi-web-ui 自身管理状态或已有专门实现的斜杠命令，不交给 ACP 原生透传以免冲突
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

// 预置 agy acp 已知原生命令（在首次连接尚未收到 available_commands_update 前立即可供补全）
const DEFAULT_ACP_SLASH_COMMANDS: ReadonlyArray<readonly [string, string, string]> = [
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
	[
		"agy-customizations",
		"Antigravity 自定义系统（技能/规则/插件/MCP）参考",
		"Guide and reference for Antigravity Customizations.",
	],
	["antigravity-guide", "Antigravity CLI/IDE/SDK 使用指南", "Guide and sitemap for Google Antigravity."],
	[
		"video-transcribe",
		"提取在线或本地音视频逐字稿与文案",
		"Extract transcript/subtitles from video URLs or local media files.",
	],
];

interface AcpPermissionOption {
	kind?: string;
	optionId?: string;
	name?: string;
}

interface PendingAcpPermission {
	proc: ChildProcess;
	rpcId: number | string;
	options: AcpPermissionOption[];
	toolName: string;
}

interface AcpSlashCommandEntry {
	name?: unknown;
	description?: unknown;
}

interface AcpContentBlock {
	type: "text" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

interface AcpToolOutputObject {
	output?: unknown;
	error?: unknown;
	exit_code?: number;
}

interface AcpSessionUpdate {
	sessionUpdate?: string;
	availableCommands?: AcpSlashCommandEntry[];
	content?: { text?: string } | Array<{ text?: string; content?: { text?: string } }>;
	toolCallId?: string;
	name?: string;
	title?: string;
	kind?: string;
	status?: string;
	args?: Record<string, unknown>;
	rawInput?: Record<string, unknown>;
	rawOutput?: string | AcpToolOutputObject | unknown;
	used?: number;
	size?: number;
}

interface AcpElicitationChoice {
	const?: string | number;
	title?: string;
	description?: string;
}

interface AcpElicitationProperty {
	type?: string;
	title?: string;
	description?: string;
	oneOf?: AcpElicitationChoice[];
	anyOf?: AcpElicitationChoice[];
	enum?: Array<string | number>;
	items?: {
		type?: string;
		oneOf?: AcpElicitationChoice[];
		anyOf?: AcpElicitationChoice[];
		enum?: Array<string | number>;
	};
}

interface PendingAcpElicitation {
	proc: ChildProcess;
	rpcId: number | string;
	toolCallId?: string;
	schemaProps: Record<string, AcpElicitationProperty>;
	/** 问题 id -> (展示文案 label -> ACP 协议 const 值) */
	labelToConst: Map<string, Map<string, string>>;
}

interface AcpJsonRpcMessage {
	id?: number | string;
	method?: string;
	result?: unknown;
	error?: { message?: string };
	params?: {
		sessionId?: string;
		toolCallId?: string;
		mode?: string;
		message?: string;
		requestedSchema?: {
			type?: string;
			properties?: Record<string, AcpElicitationProperty>;
			required?: string[];
		};
		options?: AcpPermissionOption[];
		toolCall?: {
			toolCallId?: string;
			name?: string;
			title?: string;
			kind?: string;
			input?: unknown;
			rawInput?: unknown;
			args?: unknown;
			_meta?: Record<string, unknown>;
		};
		update?: AcpSessionUpdate;
	};
}

interface AcpPromptResponse {
	stopReason?: string;
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		cachedReadTokens?: number;
		totalTokens?: number;
	};
}

/** 旧正文块在旧 RPC 返回后若超过该静默期无新文本到达，判定尾帧已结束并立即排空延后的插话气泡 */
const STEER_TAIL_SETTLE_MS = 400;

function clearSteerTailTimer(turn: AcpActiveTurn): void {
	if (turn.steerTailTimer) {
		clearTimeout(turn.steerTailTimer);
		turn.steerTailTimer = null;
	}
}

function flushDeferredSteers(turn: AcpActiveTurn): void {
	clearSteerTailTimer(turn);
	if (turn.aborted || turn.completed || !turn.deferredSteers || turn.deferredSteers.length === 0) return;
	const pending = turn.deferredSteers.splice(0);
	for (const fn of pending) fn();
}

function armSteerTailTimer(turn: AcpActiveTurn): void {
	clearSteerTailTimer(turn);
	if (turn.aborted || turn.completed || !turn.deferredSteers || turn.deferredSteers.length === 0) return;
	if (!turn.segmentHasOutput || !turn.inTextBlock) return;
	const timer = setTimeout(() => {
		turn.steerTailTimer = null;
		flushDeferredSteers(turn);
	}, STEER_TAIL_SETTLE_MS);
	timer.unref?.();
	turn.steerTailTimer = timer;
}

interface AcpActiveTurn {
	seq?: number;
	sessionId: string;
	model?: string;
	sink: AgentEventSink | null;
	aborted: boolean;
	completed: boolean;
	hadText: boolean;
	inTextBlock?: boolean;
	contextTokens?: number;
	contextWindow?: number;
	promptRpcId?: number;
	/** 原生并发 session/prompt steer 接管前，旧 RPC 返回时通知 steerTurn 的回调表 */
	steerAcceptCallbacks?: Map<number, () => void>;
	/** 被 steer 接管提前返回的旧 session/prompt 累计用量 */
	accumulatedUsage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
	};
	/** steer 成功后主动合成的用户消息队列，用于防重忽略引擎可能重复下发的 user_message_chunk */
	pendingSynthesizedSteers?: string[];
	/** 当前助手段是否已有实质输出（思考/正文/工具），用于避免上一轮尚无输出时提前落位插话气泡 */
	segmentHasOutput?: boolean;
	/** 最近一次落位是否为 steer 用户气泡（且之后尚无助手输出），用于连续插话时立即紧邻落位 */
	lastEmittedSteerPendingOutput?: boolean;
	/** 旧 RPC 返回时尚无输出而被延后落位的插话回调队列（FIFO） */
	deferredSteers?: Array<() => void>;
	/** 最近一次收到有效正文流式分片的时间戳（用于判定旧正文尾帧是否已静默结束） */
	lastTextChunkAt?: number;
	/** 旧正文尾帧静默期定时器，避免新回复直接输出纯文本时延后插话长期滞留 */
	steerTailTimer?: ReturnType<typeof setTimeout> | null;
	/** 当前文本段已输出的流式正文，用于 steer 期间过滤底层重放的重复 agent_message_chunk */
	currentTextBuf?: string;
	/** steer 发出时快照的已输出正文基线（非空表示正在过滤旧 RPC 结束前可能重放的正文） */
	steerReplayBase?: string;
	/** 已匹配丢弃的重放偏移量 */
	steerReplayCursor?: number;
	seenToolStarts: Set<string>;
	seenToolEnds: Set<string>;
	pendingToolOutputs: Map<string, string>;
	toolCallMeta?: Map<string, { name: string; args: Record<string, unknown> }>;
	transcriptPath?: string;
	transcriptOffset?: number;
	lastToolReconcileSize?: number;
	pendingHookCheck?: boolean;
	seenHookSteps?: Set<number>;
	hookRetryTimers?: Set<ReturnType<typeof setTimeout>>;
	resolve?: () => void;
}

const MAX_HOOK_TAIL_READ_BYTES = 256 * 1024;
/** 落盘滞后时的阶梯异步补扫间隔（毫秒），不阻塞流式吐字 */
const HOOK_BACKFILL_DELAYS_MS = [150, 450, 1200] as const;

function clearAgyHookRetryTimers(turn: { hookRetryTimers?: Set<ReturnType<typeof setTimeout>> }): void {
	if (!turn.hookRetryTimers || turn.hookRetryTimers.size === 0) return;
	for (const timer of turn.hookRetryTimers) {
		clearTimeout(timer);
	}
	turn.hookRetryTimers.clear();
}

/**
 * 流式期间对账未收到 ACP 结束事件的工具调用：仅在 transcript.jsonl 文件增长且已落盘对应完成记录时补发 onToolEnd，绝不盲关运行中工具。
 */
export function reconcilePendingAgyTools(turn: AcpActiveTurn): void {
	if (!turn.sink || !turn.sessionId || !turn.transcriptPath || turn.aborted || turn.completed) return;
	const pendingIds: string[] = [];
	for (const callId of turn.seenToolStarts) {
		if (!turn.seenToolEnds.has(callId)) pendingIds.push(callId);
	}
	if (pendingIds.length === 0) return;

	let size = 0;
	try {
		size = statSync(turn.transcriptPath).size;
	} catch {
		return;
	}
	if (size === turn.lastToolReconcileSize) return;
	turn.lastToolReconcileSize = size;

	for (const callId of pendingIds) {
		const meta = turn.toolCallMeta?.get(callId);
		if (!meta?.name) continue;
		const res = findLatestToolOutput(turn.sessionId, meta.name, meta.args, { requireAllSettled: true });
		if (!res.found) continue;
		turn.seenToolEnds.add(callId);
		turn.sink.onToolEnd(callId, { output: res.output || turn.pendingToolOutputs.get(callId) || "" });
	}
}

/**
 * 调度短周期阶梯异步补扫，捕获在 ACP 首帧之后才刷入 transcript.jsonl 的 Hook（如 PreInvocation）。
 * 扫到任意新 Hook 或回合结束/取消时自动清理剩余定时器。
 */
function scheduleAgyHookBackfill(turn: AcpActiveTurn): void {
	if (!turn.transcriptPath || turn.aborted || turn.completed) return;
	clearAgyHookRetryTimers(turn);
	const timers = (turn.hookRetryTimers ??= new Set<ReturnType<typeof setTimeout>>());
	for (const delayMs of HOOK_BACKFILL_DELAYS_MS) {
		const timer = setTimeout(() => {
			timers.delete(timer);
			if (turn.aborted || turn.completed || !turn.sink) return;
			turn.pendingHookCheck = true;
			const emitted = flushPendingAgyHookEvents(turn);
			if (emitted > 0) {
				clearAgyHookRetryTimers(turn);
			}
		}, delayMs);
		timer.unref?.();
		timers.add(timer);
	}
}

/**
 * 增量读取 transcript.jsonl 新增的完整行，将 agy Hook（如 PreInvocation）透传为标准工具流事件。
 * 仅在工具结束后的步骤切换间隙触发（pendingHookCheck === true），正常流式吐字期间零磁盘开销。
 */
export function flushPendingAgyHookEvents(turn: {
	transcriptPath?: string;
	transcriptOffset?: number;
	lastToolReconcileSize?: number;
	pendingHookCheck?: boolean;
	seenHookSteps?: Set<number>;
	sink: AgentEventSink | null;
}): number {
	if (!turn.pendingHookCheck || !turn.transcriptPath || !turn.sink) return 0;
	turn.pendingHookCheck = false;
	let size = 0;
	try {
		size = statSync(turn.transcriptPath).size;
	} catch {
		return 0;
	}
	let offset = typeof turn.transcriptOffset === "number" && turn.transcriptOffset >= 0 ? turn.transcriptOffset : 0;
	if (size < offset) offset = 0;
	if (size <= offset) return 0;

	// 防御单步超大输出：超过上限时仅读取末尾窗口
	const readStart = size - offset > MAX_HOOK_TAIL_READ_BYTES ? size - MAX_HOOK_TAIL_READ_BYTES : offset;
	const readLen = size - readStart;
	const buf = Buffer.allocUnsafe(readLen);
	let bytesRead = 0;
	let fd: number | null = null;
	try {
		fd = openSync(turn.transcriptPath, "r");
		bytesRead = readSync(fd, buf, 0, readLen, readStart);
	} catch (error) {
		agyAcpLog.debug("agy_acp.hook.read_failed", {
			file: turn.transcriptPath,
			error: error instanceof Error ? error.message : String(error),
		});
		return 0;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
	if (bytesRead <= 0) return 0;
	const slice = buf.subarray(0, bytesRead);
	const lastNewline = slice.lastIndexOf(0x0a);
	if (lastNewline < 0) return 0;

	// 仅推进到最后一个换行符之后，避免吞掉尚未写完的半行 JSON
	turn.transcriptOffset = readStart + lastNewline + 1;
	const chunk = slice.subarray(0, lastNewline).toString("utf-8");
	// 快速预检：不含 Hook 注入标识时跳过 JSON.parse
	if (!chunk.includes("injected by a ")) return 0;

	const seen = (turn.seenHookSteps ??= new Set<number>());
	let emitted = 0;
	for (const line of chunk.split("\n")) {
		if (!line || !line.includes("injected by a ")) continue;
		let step: { step_index?: number; type?: string; content?: unknown; created_at?: unknown };
		try {
			step = JSON.parse(line);
		} catch {
			agyAcpLog.debug("agy_acp.hook.line_parse_skipped", { file: turn.transcriptPath });
			continue;
		}
		if (step.type !== "SYSTEM_MESSAGE") continue;
		const hook = extractHookSystemMessage(step.content);
		if (!hook) continue;
		const stepIdx = typeof step.step_index === "number" ? step.step_index : -1;
		if (stepIdx >= 0 && seen.has(stepIdx)) continue;
		if (stepIdx >= 0) seen.add(stepIdx);
		const callId = stepIdx >= 0 ? `agy-hook-tc-${stepIdx}` : `agy-hook-tc-${Date.now()}-${emitted}`;
		const parsedTs = typeof step.created_at === "string" ? Date.parse(step.created_at) : Number.NaN;
		const timestamp = Number.isFinite(parsedTs) ? parsedTs : undefined;
		if (typeof turn.sink.onHookEvent === "function") {
			turn.sink.onHookEvent({
				callId,
				hookEvent: hook.hookEvent,
				message: hook.message,
				timestamp,
				phase: inferHookPhase(hook.hookEvent),
			});
		} else {
			turn.sink.onToolStart(callId, "hook", { hook: hook.hookEvent });
			turn.sink.onToolEnd(callId, { output: hook.message });
		}
		emitted++;
	}
	return emitted;
}

export interface AgyAcpEphemeralPromptParams {
	messages: QuickAskMessage[];
	model?: string | null;
	thinkingLevel?: string;
	systemPrompt?: string;
	signal?: AbortSignal;
	onDelta?: (delta: string) => void;
}

/**
 * 探测 Antigravity ACP 引擎（底层共用 agy 二进制）
 */
export async function probeAgyAcp(
	executablePath?: string,
): Promise<{ installed: boolean; version?: string; error?: string }> {
	return probeAgy(executablePath);
}

/**
 * 从 ACP tool_call_update 事件中提取可读的工具输出文本。
 *
 * agy 的输出主通道是 rawOutput（严格形态），故传入 preferRawOutput: true；
 * 解包后仍套用 agy 原有的 Created/Completed 时间戳清洗。
 */
function extractAcpToolOutput(update: AcpSessionUpdate | null | undefined): string {
	return cleanAgyToolOutput(extractAcpToolOutputText(update, { preferRawOutput: true }));
}

let sharedQuickAskAcpDriver: AgyAcpDriver | null = null;

/**
 * 获取全服务端共享的随手问极简 AgyAcpDriver 单例（独立进程 + `--agent quick-ask`）
 */
export function getQuickAskAcpDriver(): AgyAcpDriver {
	if (!sharedQuickAskAcpDriver) {
		sharedQuickAskAcpDriver = new AgyAcpDriver(ensureAgyQuickAskDir(), {
			extraArgs: ["--agent", AGY_QUICK_ASK_AGENT_NAME],
		});
	}
	return sharedQuickAskAcpDriver;
}

/**
 * 组装常驻 `agy acp --stdio` 子进程启动参数，并在需要时预挂载随手问目录
 */
export function buildAgyAcpSpawnArgs(
	cwd: string,
	options: {
		skipPermissions?: boolean;
		extraArgs?: ReadonlyArray<string>;
		quickAskDir?: string;
		geminiDir?: string | null;
	},
): string[] {
	const extraArgs = options.extraArgs ?? [];
	const quickAskDir = options.quickAskDir ?? ensureAgyQuickAskDir();
	const resolvedQuickAsk = resolve(quickAskDir);
	const hasExplicitAddDir = extraArgs.some(
		(arg, i) =>
			(arg === "--add-dir" && extraArgs[i + 1] && resolve(extraArgs[i + 1]) === resolvedQuickAsk) ||
			(arg.startsWith("--add-dir=") && resolve(arg.slice("--add-dir=".length)) === resolvedQuickAsk),
	);
	// 若当前工作目录已自定义 .agents/agents/quick-ask/agent.md，则不额外挂载兜底目录，优先使用目录自身配置
	const hasLocalQuickAskAgent = existsSync(join(cwd, ".agents", "agents", AGY_QUICK_ASK_AGENT_NAME, "agent.md"));
	const preloadArgs =
		resolve(cwd) !== resolvedQuickAsk && !hasExplicitAddDir && !hasLocalQuickAskAgent ? ["--add-dir", quickAskDir] : [];
	const hasExplicitGeminiDir = extraArgs.some(
		(arg) =>
			arg === "--gemini-dir" ||
			arg === "--gemini_dir" ||
			arg.startsWith("--gemini-dir=") ||
			arg.startsWith("--gemini_dir="),
	);
	const geminiDirArgs = options.geminiDir && !hasExplicitGeminiDir ? ["--gemini-dir", options.geminiDir] : [];
	if (options.skipPermissions === false) {
		// 非 bypassPermissions 模式下不传 --dangerously-skip-permissions，完全读取 agy 原生配置中的 toolPermission
		return ["acp", "--stdio", ...geminiDirArgs, ...preloadArgs, ...extraArgs];
	}
	return ["acp", "--stdio", "--dangerously-skip-permissions", ...geminiDirArgs, ...preloadArgs, ...extraArgs];
}

/**
 * Antigravity ACP 驱动（通过常驻 `agy acp --stdio` JSON-RPC 2.0 通信）
 */
export class AgyAcpDriver extends BaseAgentDriver {
	readonly id = "agy-acp";
	readonly name = "Antigravity (ACP)";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		systemPromptChannel: "append-flag",
	};
	executablePath?: string;
	extraArgs: string[];
	quickAskDir?: string;
	private agentDir?: string;
	private dataDir?: string;
	currentModel = "default";
	currentThinkingLevel = "off";
	activeSessionId: string | null = null;

	// 常驻 ACP 子进程与 JSON-RPC 状态
	activeProcess: ChildProcess | null = null;
	activeSpawnCwd: string | null = null;
	initPromise: Promise<unknown> | null = null;

	/** ACP stdio JSON-RPC 传输底座（报文拼装 / pending 生命周期单源） */
	private readonly rpc = new AcpStdioRpc({ label: "agy-acp" });

	/** 下一个 JSON-RPC 请求 id：薄委托到 rpc，存量单测直接读写本属性 */
	get nextRpcId(): number {
		return this.rpc.nextRpcId;
	}

	set nextRpcId(v: number) {
		this.rpc.nextRpcId = v;
	}

	/** 挂起中的 RPC 表：薄委托到 rpc，存量单测直接读写本属性 */
	get pendingRpcs(): Map<number | string, AcpPendingRpcEntry> {
		return this.rpc.pendingRpcs;
	}

	idleTimer: ReturnType<typeof setTimeout> | null = null;
	compactingPromise: Promise<AgyCompactResult> | null = null;
	activeStderr = "";

	// 当前常驻进程中已加载的 ACP 会话状态（sessionId -> 状态），支持多会话切换免重复 resume 与重设模型
	loadedSessions = new Map<string, { cwd: string; modelId: string; effort: string; mode?: string }>();

	// 当前活跃回合映射表（sessionId -> turn），支持同一常驻 ACP 进程内主会话与临时会话并发隔离
	turnSeq = 0;
	activeTurns = new Map<string, AcpActiveTurn>();
	mainTurnSessionId: string | null = null;

	// ACP 原生斜杠命令列表（name -> { zh, en }）及变更标记
	nativeSlashCommands = new Map<string, { zh: string; en: string }>(
		DEFAULT_ACP_SLASH_COMMANDS.map(([name, zh, en]) => [name, { zh, en }]),
	);
	slashCommandsChanged = false;
	lastContextWindow = 0;
	lastContextTokens = 0;
	private systemPromptAppendix = "";
	activeProxyKey = "";
	activeSkipPermissions = true;
	activeGeminiRouteKey = "";
	unregisterProxyDriver: (() => void) | null = null;
	// 缓存当前常驻 agy acp 进程的 ConnectRPC 明文 HTTP 端口，避免每次回滚重复探测
	private connectRpcPid: number | null = null;
	private connectRpcPort: number | null = null;
	// 记录最近一次 ConnectRPC 端口探测是否被 agy 1.6.0+ 的 CSRF 鉴权拦截
	private connectRpcCsrfBlockedPid: number | null = null;
	// 缓存 ACP initialize 返回的 agentInfo.version，用于判定是否支持按 messageId 截断的 session/fork（agy 1.6.0+）
	private agentVersion: string | null = null;
	// 正在进行中的 ConnectRPC 端口探测（按 pid 去重，避免并发插队/回滚重复探测）
	private connectRpcDiscovering: { pid: number; promise: Promise<number | null> } | null = null;
	// 记录通过 session/fork 产出的新会话来源与截断上限，供未生成 transcript.jsonl 前连续回滚追溯步骤序号
	private static forkSourceMap = new Map<string, { sourceSessionId: string; maxStepIndex: number }>();
	private static readonly MAX_FORK_SOURCE_ENTRIES = 200;
	// 在 session/load 刷新游标期间静默抑制对应 sessionId 的历史消息重放通知
	private suppressReplaySessionIds = new Set<string>();
	// 引擎异步推送会话标题更新时的宿主回调（如 ACP session_info_update）
	private sessionTitleListener?: (sessionId: string, title: string) => void;
	// 待用户应答的 ACP elicitation/create 请求（requestId -> 挂起上下文）
	private pendingElicitations = new Map<string, PendingAcpElicitation>();
	// 用户作答后缓存的格式化结果（toolCallId -> 工具输出），用于补全 agy tool_call_update 的空 rawOutput
	private completedElicitationOutputs = new Map<string, { output: string; isError: boolean }>();
	private static globalElicitSeq = 0;
	// 待用户应答的 ACP session/request_permission 请求（requestId -> 挂起上下文）
	private pendingPermissions = new Map<string, PendingAcpPermission>();
	private static globalPermissionSeq = 0;
	// 正在执行 ensureAcpReady/prepareSession 的未登记轮次数，防止 dispose 期间被误判为空闲入池
	private pendingPromptPrepares = 0;
	// 正在主动关闭常驻子进程时置位：关闭期返回的 end_turn 不是正常完成，避免被误判为任务已结束
	private closingProcess = false;
	// 实例级权限模式：按 driver 独立隔离，避免跨会话/多客户端互相覆盖
	private permissionMode: string = AGY_DEFAULT_PERMISSION_MODE;

	constructor(cwd: string, options: AgyDriverOptions = {}) {
		super(cwd);
		this.executablePath = options.executablePath;
		this.extraArgs = options.extraArgs ?? [];
		this.quickAskDir = options.quickAskDir;
		this.agentDir = options.agentDir;
		this.dataDir = options.dataDir;
		this.unregisterProxyDriver = registerBillionContextDriver(this);
	}

	/** 构造 ACP session 所需的 MCP 服务列表；随手问极简模式保持零注入。 */
	private getMcpServers(cwd: string = this.cwd) {
		if (this.quickAskDir || this.extraArgs.includes("quick-ask")) return [];
		return toAcpMcpServers(
			collectEnabledMcpServers({
				cwd,
				agentDir: this.agentDir,
				dataDir: this.dataDir,
			}),
		);
	}

	hasActiveTurn(): boolean {
		return this.activeTurns.size > 0 || this.pendingPromptPrepares > 0;
	}

	getActiveProxyKey(): string {
		return this.activeProxyKey;
	}

	override setCwd(cwd: string): void {
		if (this.cwd !== cwd) {
			super.setCwd(cwd);
			// 同客户端切换项目目录后立即关闭旧常驻子进程，确保下次按新 cwd 启动（不污染 Active Workspaces/前缀，也不影响其他客户端）
			if (this.activeTurns.size === 0) {
				this.stopPersistentProcess();
			}
		}
	}

	async createSession(): Promise<string> {
		this.activeSessionId = null;
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		const nextId = sessionId || null;
		if (nextId !== this.activeSessionId) {
			this.activeSessionId = nextId;
		}
	}

	getActiveSessionId(): string | null {
		return this.activeSessionId;
	}

	getSessionId(): string | null {
		return this.activeSessionId;
	}

	restoreSession(sessionId: string): void {
		void this.resumeSession(sessionId);
	}

	resetSession(): void {
		this.activeSessionId = null;
		this.loadedSessions.clear();
	}

	override invalidateSession(sessionId: string): void {
		if (sessionId) {
			this.loadedSessions.delete(sessionId);
		}
	}

	dispose(): void {
		this.clearIdleTimer();
		this.unregisterProxyDriver?.();
		this.unregisterProxyDriver = null;
		void this.abort();
		this.stopPersistentProcess();
	}

	override setThinkingLevel(level: string): void {
		this.currentThinkingLevel = level || "off";
	}

	/** UI 权限模式选择器（复用 ClaudePermissionBar 通道） */
	override permissionModeOptions(): string[] {
		return [...AGY_PERMISSION_MODES];
	}

	override currentPermissionMode(): string {
		return this.permissionMode;
	}

	override setPermissionMode(mode: string): void {
		if (!(AGY_PERMISSION_MODES as readonly string[]).includes(mode)) return;
		this.permissionMode = mode;
		const proc = this.activeProcess;
		if (!proc || proc.exitCode !== null || proc.killed) return;
		const targetSkip = agyUsesSkipPermissions(mode);
		if (this.activeSkipPermissions !== targetSkip) {
			// 跨 bypassPermissions 边界：生成中不中断，等全部活跃回合结束后再重建子进程
			if (!this.hasActiveTurn()) {
				this.stopPersistentProcess();
			}
			return;
		}
		const sid = this.activeSessionId;
		if (sid) {
			void this.applyEnginePermissionMode(proc, sid);
		}
	}

	/** 若目标引擎模式与会话缓存不一致，下发 session/set_mode 并同步缓存 */
	private async applyEnginePermissionMode(proc: ChildProcess, sid: string, throwOnError = false): Promise<void> {
		const engineMode = agyEngineModeFor(this.permissionMode);
		const entry = this.loadedSessions.get(sid);
		if (entry && entry.mode === engineMode) return;
		try {
			await this.sendRpc(proc, "session/set_mode", {
				sessionId: sid,
				modeId: engineMode,
			});
			if (agyEngineModeFor(this.permissionMode) === engineMode && entry) {
				entry.mode = engineMode;
			}
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			console.warn(`[agy-acp] session/set_mode(${engineMode}) failed:`, reason);
			if (throwOnError && (engineMode === "plan" || engineMode === "default")) {
				throw new Error(`切换权限模式失败（${engineMode}）：${reason}`);
			}
		}
	}

	/** 回合全部结束后，若期间跨过 bypassPermissions 边界则静默清理旧进程，下一轮按新参数拉起 */
	private maybeCleanupAfterPermissionChange(): void {
		if (
			this.activeTurns.size === 0 &&
			this.activeProcess &&
			this.activeSkipPermissions !== agyUsesSkipPermissions(this.permissionMode)
		) {
			this.stopPersistentProcess();
		}
	}

	override getSupportedThinkingLevels(_modelId?: string): string[] {
		return ["off", "low", "medium", "high", "xhigh", "max"];
	}

	override async setModel(modelId: string): Promise<void> {
		const next = modelId || "default";
		if (this.currentModel !== next) {
			this.currentModel = next;
			this.lastContextWindow = 0;
			this.lastContextTokens = 0;
		}
	}

	/**
	 * 判断当前 agy ACP Server 版本是否支持按 _meta.jetbrains.air.fork.messageId 截断的 session/fork（1.6.0+）
	 * 若未获取到版本（如旧握手或单测直调），默认允许尝试；明确低于 1.6.0 时跳过，避免静默执行全量 fork 导致假回滚
	 */
	private supportsMessageIdFork(): boolean {
		const ver = this.agentVersion;
		if (!ver) return true;
		const match = /^v?(\d+)\.(\d+)/.exec(ver);
		if (!match) return true;
		const major = Number(match[1]);
		const minor = Number(match[2]);
		return major > 1 || (major === 1 && minor >= 6);
	}

	/**
	 * 记录分叉新会话的来源会话与最大有效 step_index，支持分叉后未落盘 transcript.jsonl 前的连续回滚
	 */
	private static recordForkSource(newSessionId: string, sourceSessionId: string, maxStepIndex: number): void {
		if (!newSessionId || !sourceSessionId || newSessionId === sourceSessionId) return;
		AgyAcpDriver.forkSourceMap.delete(newSessionId);
		AgyAcpDriver.forkSourceMap.set(newSessionId, { sourceSessionId, maxStepIndex });
		while (AgyAcpDriver.forkSourceMap.size > AgyAcpDriver.MAX_FORK_SOURCE_ENTRIES) {
			const oldestKey = AgyAcpDriver.forkSourceMap.keys().next().value;
			if (oldestKey === undefined) break;
			AgyAcpDriver.forkSourceMap.delete(oldestKey);
		}
	}

	/**
	 * 定位会话对应的 transcript.jsonl；若新分叉会话尚未生成自身 transcript，则沿 forkSourceMap 追溯祖先并施加步骤上限
	 */
	private resolveTranscriptSource(sessionId: string): { transcriptPath: string; maxStepIndex: number } | null {
		let curSid = sessionId;
		let maxStepIndex = Number.POSITIVE_INFINITY;
		const visited = new Set<string>();
		for (let depth = 0; depth < 16 && curSid && !visited.has(curSid); depth++) {
			visited.add(curSid);
			const transcriptPath = resolveAgyTranscriptPath(curSid);
			if (transcriptPath && existsSync(transcriptPath)) {
				return { transcriptPath, maxStepIndex };
			}
			const source = AgyAcpDriver.forkSourceMap.get(curSid);
			if (!source) break;
			maxStepIndex = Math.min(maxStepIndex, source.maxStepIndex);
			curSid = source.sourceSessionId;
		}
		return null;
	}

	/**
	 * 从 transcript.jsonl 解析目标 USER_INPUT 的 step_index，并计算需回滚到的目标步骤索引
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
	): number | "noop" | null {
		const resolved = this.resolveTranscriptSource(sessionId);
		if (!resolved) return null;
		const { transcriptPath, maxStepIndex } = resolved;
		let raw = "";
		try {
			raw = readFileSync(transcriptPath, "utf8");
		} catch (error) {
			agyAcpLog.warn("agy_acp.revert.transcript_read_failed", {
				sid: sessionId,
				file: transcriptPath,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
		const extractUserRequestBody = (content: string): string => {
			const m = /<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/.exec(content);
			return (m ? m[1] : content).trim();
		};
		const stepMap = new Map<number, { step_index: number; type?: string; createdAtMs?: number; userText?: string }>();
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = JSON.parse(trimmed) as {
					step_index?: unknown;
					type?: unknown;
					created_at?: unknown;
					content?: unknown;
				};
				if (typeof parsed.step_index === "number" && Number.isFinite(parsed.step_index)) {
					if (parsed.step_index > maxStepIndex) continue;
					// 同一 step_index 再次出现说明之前发生过回滚并重跑，覆盖为最新分支并清理更大序号的旧分叉残留
					for (const k of stepMap.keys()) {
						if (k > parsed.step_index) {
							stepMap.delete(k);
						}
					}
					const createdAtMs = typeof parsed.created_at === "string" ? Date.parse(parsed.created_at) : Number.NaN;
					const userText = typeof parsed.content === "string" ? extractUserRequestBody(parsed.content) : undefined;
					stepMap.set(parsed.step_index, {
						step_index: parsed.step_index,
						type: typeof parsed.type === "string" ? parsed.type : undefined,
						createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined,
						userText,
					});
				}
			} catch {
				// 忽略单行损坏的 JSON
			}
		}
		const userInputs = Array.from(stepMap.values())
			.sort((a, b) => a.step_index - b.step_index)
			.filter((entry) => entry.type === "USER_INPUT");
		if (userInputs.length === 0) return null;

		let target: { step_index: number } | undefined;
		// 1. 优先匹配历史同步下来的 agy-u-<step_index> ID
		const idMatch = /^agy-u-(\d+)$/.exec(options.messageId || "");
		if (idMatch) {
			const targetStep = Number.parseInt(idMatch[1], 10);
			target = userInputs.find((entry) => entry.step_index === targetStep);
		}
		// 2. 针对新发送消息 (u-<ts>-<rand>) 或序号错位的长会话：按文本内容与时间戳精确匹配
		let targetTs =
			typeof options.messageTimestamp === "number" && Number.isFinite(options.messageTimestamp)
				? options.messageTimestamp
				: Number.NaN;
		if (!Number.isFinite(targetTs)) {
			const tsMatch = /^u-(\d{10,15})-/.exec(options.messageId || "");
			if (tsMatch) targetTs = Number.parseInt(tsMatch[1], 10);
		}
		const normText = options.messageText?.trim();
		if (!target && normText) {
			const textMatches = userInputs.filter((entry) => entry.userText === normText);
			if (textMatches.length === 1) {
				target = textMatches[0];
			} else if (textMatches.length > 1) {
				if (Number.isFinite(targetTs)) {
					target = textMatches.reduce((best, cur) => {
						const bestDiff = best.createdAtMs !== undefined ? Math.abs(best.createdAtMs - targetTs) : Infinity;
						const curDiff = cur.createdAtMs !== undefined ? Math.abs(cur.createdAtMs - targetTs) : Infinity;
						return curDiff < bestDiff ? cur : best;
					});
				} else {
					target = textMatches[textMatches.length - 1];
				}
			}
		}
		// 3. 纯附件等无文本消息：按时间戳近邻匹配（30 秒容差）
		if (!target && Number.isFinite(targetTs)) {
			let bestEntry: (typeof userInputs)[number] | undefined;
			let bestDiff = 30_000;
			for (const entry of userInputs) {
				if (entry.createdAtMs === undefined) continue;
				const diff = Math.abs(entry.createdAtMs - targetTs);
				if (diff <= bestDiff) {
					bestDiff = diff;
					bestEntry = entry;
				}
			}
			target = bestEntry;
		}
		// 4. 若目标消息（及之后）均尚未写入 transcript.jsonl（例如刚发送即遇停服中断），无需底层回滚，仅裁剪前端会话即可
		if (!target && !options.inclusive && options.userTurnIndex >= userInputs.length) {
			const lastEntry = userInputs[userInputs.length - 1];
			if (
				!Number.isFinite(targetTs) ||
				lastEntry.createdAtMs === undefined ||
				lastEntry.createdAtMs <= targetTs + 1000
			) {
				return "noop";
			}
		}
		// 5. 最后回退按 userTurnIndex 索引匹配
		if (!target && options.userTurnIndex >= 0 && options.userTurnIndex < userInputs.length) {
			target = userInputs[options.userTurnIndex];
		}
		if (!target) return null;
		if (options.inclusive) {
			return target.step_index;
		}
		if (target.step_index <= 0) return null;
		return target.step_index - 1;
	}

	/**
	 * 异步枚举指定进程正在监听的本地 TCP 端口（不阻塞 Node 主线程）
	 */
	private async listListeningPortsForPid(pid: number): Promise<number[]> {
		const ports = new Set<number>();
		if (process.platform === "linux") {
			// 优先通过 ss -tlnp 精确匹配进程 PID
			try {
				const { stdout: out } = await execFileAsync("ss", ["-tlnp"], { encoding: "utf8", timeout: 2000 });
				for (const line of out.split("\n")) {
					if (!line.includes(`pid=${pid},`) && !line.includes(`pid=${pid})`)) continue;
					const m = /(?:127\.0\.0\.1|0\.0\.0\.0|\*|\[::1?\]):(\d+)\b/.exec(line);
					if (m) {
						const port = Number.parseInt(m[1], 10);
						if (port > 0 && port <= 65535) ports.add(port);
					}
				}
			} catch (error) {
				agyAcpLog.debug("agy_acp.ports.ss_failed", {
					pid,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			// 若 ss 不可用或未命中，兜底读取 /proc/<pid>/fd socket inode 并匹配 /proc/<pid>/net/tcp
			if (ports.size === 0) {
				try {
					const socketInodes = new Set<string>();
					const fdDir = `/proc/${pid}/fd`;
					for (const name of await readdir(fdDir)) {
						try {
							const target = await readlink(join(fdDir, name));
							const m = /^socket:\[(\d+)\]$/.exec(target);
							if (m) socketInodes.add(m[1]);
						} catch {}
					}
					if (socketInodes.size > 0) {
						const tcpRaw = await readFile(`/proc/${pid}/net/tcp`, "utf8");
						for (const line of tcpRaw.split("\n").slice(1)) {
							const cols = line.trim().split(/\s+/);
							if (cols.length < 10 || cols[3] !== "0A") continue;
							if (!socketInodes.has(cols[9])) continue;
							const [ipHex, portHex] = (cols[1] || "").split(":");
							if (ipHex !== "0100007F" && ipHex !== "00000000") continue;
							const port = Number.parseInt(portHex || "", 16);
							if (port > 0 && port <= 65535) ports.add(port);
						}
					}
				} catch (error) {
					agyAcpLog.debug("agy_acp.ports.proc_failed", {
						pid,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		} else if (process.platform === "win32") {
			try {
				const { stdout: out } = await execFileAsync("netstat", ["-ano", "-p", "tcp"], {
					encoding: "utf8",
					timeout: 3000,
					windowsHide: true,
				});
				for (const line of out.split(/\r?\n/)) {
					if (!/\bLISTENING\b/i.test(line)) continue;
					const cols = line.trim().split(/\s+/);
					if (cols.length < 5 || Number.parseInt(cols[cols.length - 1], 10) !== pid) continue;
					const m = /:(\d+)$/.exec(cols[1] || "");
					if (m) {
						const port = Number.parseInt(m[1], 10);
						if (port > 0 && port <= 65535) ports.add(port);
					}
				}
			} catch (error) {
				agyAcpLog.debug("agy_acp.ports.netstat_failed", {
					pid,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return Array.from(ports);
	}

	/**
	 * 探测当前常驻 agy acp 进程的明文 HTTP ConnectRPC 端口并缓存（同 PID 并发去重）
	 */
	private async discoverConnectRpcPort(pid: number): Promise<number | null> {
		if (this.connectRpcPid === pid && this.connectRpcPort !== null) {
			return this.connectRpcPort;
		}
		if (this.connectRpcDiscovering?.pid === pid) {
			return this.connectRpcDiscovering.promise;
		}
		const promise = this.probeConnectRpcPort(pid).finally(() => {
			if (this.connectRpcDiscovering?.promise === promise) {
				this.connectRpcDiscovering = null;
			}
		});
		this.connectRpcDiscovering = { pid, promise };
		return promise;
	}

	private async probeConnectRpcPort(pid: number): Promise<number | null> {
		this.connectRpcCsrfBlockedPid = null;
		const candidates = await this.listListeningPortsForPid(pid);
		for (const port of candidates) {
			try {
				const res = await fetch(
					`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/RevertToCascadeStep`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: "{}",
						signal: AbortSignal.timeout(2000),
					},
				);
				if (res.status === 400) {
					const body = await res.text().catch(() => "");
					if (body.includes("invalid_argument")) {
						this.connectRpcPid = pid;
						this.connectRpcPort = port;
						return port;
					}
				} else if (res.status === 401) {
					const body = await res.text().catch(() => "");
					if (/csrf|unauthenticated/i.test(body)) {
						this.connectRpcCsrfBlockedPid = pid;
						agyAcpLog.warn("agy_acp.connect_rpc.csrf_blocked", { pid, port });
					}
				}
			} catch (error) {
				// 忽略 TLS 端口重置连接或其他非明文 HTTP 端口错误
				agyAcpLog.debug("agy_acp.connect_rpc.probe_failed", {
					pid,
					port,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return null;
	}

	/**
	 * 优先通过官方 ACP 按轮次 session/fork（_meta.jetbrains.air.fork.messageId）无损回滚并换绑新会话；
	 * 仅在旧版 agy 不支持 session/fork 时回退至本地 ConnectRPC RevertToCascadeStep。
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
		if (!sessionId) {
			return { ok: false, reason: "缺少 sessionId" };
		}
		try {
			const revertStepIndex = this.resolveRevertStepIndex(sessionId, options);
			if (revertStepIndex === "noop") {
				return { ok: true };
			}
			if (revertStepIndex === null) {
				return {
					ok: false,
					reason: `无法从 transcript.jsonl 解析可回滚步骤（messageId=${options.messageId}, userTurnIndex=${options.userTurnIndex}）`,
				};
			}

			const proc = await this.ensureAcpReady();
			const mcpServers = this.getMcpServers();
			const sessionMeta = this.buildSystemPromptMeta();
			const ensureSessionResumed = async () => {
				// 抑制恢复期间可能推送的历史重放通知，仅加载底层 run state
				this.suppressReplaySessionIds.add(sessionId);
				try {
					await this.sendRpc(proc, "session/resume", {
						sessionId,
						cwd: this.cwd,
						mcpServers,
						...(sessionMeta ? { _meta: sessionMeta } : {}),
					});
					this.loadedSessions.set(sessionId, { cwd: this.cwd, modelId: "", effort: "" });
				} catch (resumeErr) {
					console.warn("[agy-acp] revertToTurn pre-resume failed:", resumeErr);
				} finally {
					this.suppressReplaySessionIds.delete(sessionId);
				}
			};

			if (!this.loadedSessions.has(sessionId)) {
				await ensureSessionResumed();
			}

			// 1. 主路径：通过官方 ACP 按轮次 session/fork 无损截断并生成新底层会话，完全绕开 agy 1.6.0+ 的 ConnectRPC CSRF 限制
			// 若已知当前 agy 版本低于 1.6.0（可能支持全量 session/fork 但忽略 _meta.jetbrains.air.fork 导致假回滚），直接走 ConnectRPC 兼容路径
			const canUseMessageIdFork = this.supportsMessageIdFork();
			const existingJetbrains =
				sessionMeta && typeof sessionMeta.jetbrains === "object" && sessionMeta.jetbrains !== null
					? (sessionMeta.jetbrains as Record<string, unknown>)
					: {};
			const existingAir =
				typeof existingJetbrains.air === "object" && existingJetbrains.air !== null
					? (existingJetbrains.air as Record<string, unknown>)
					: {};
			const forkMeta: Record<string, unknown> = {
				...(sessionMeta ?? {}),
				jetbrains: {
					...existingJetbrains,
					air: {
						...existingAir,
						fork: {
							messageId: `step-${revertStepIndex}`,
						},
					},
				},
			};
			const callAcpFork = () =>
				this.sendRpc<{ sessionId?: string }>(proc, "session/fork", {
					sessionId,
					cwd: this.cwd,
					mcpServers,
					_meta: forkMeta,
				});

			let fallbackToConnectRpc = !canUseMessageIdFork;
			let lastForkError: string | null = null;
			const retryDelaysMs = [300, 600];
			if (canUseMessageIdFork) {
				for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
					try {
						const forkRes = await callAcpFork();
						const newSid = typeof forkRes?.sessionId === "string" ? forkRes.sessionId.trim() : "";
						if (newSid) {
							// 清理旧会话缓存，且仅当旧会话是当前活跃会话时才同步切换 activeSessionId，避免后台回滚抢占前台会话
							this.loadedSessions.delete(sessionId);
							if (this.activeSessionId === sessionId) {
								this.activeSessionId = newSid;
							}
							this.loadedSessions.set(newSid, { cwd: this.cwd, modelId: "", effort: "" });
							AgyAcpDriver.recordForkSource(newSid, sessionId, revertStepIndex);
							return { ok: true, newSessionId: newSid };
						}
						// 返回空 sessionId 时兼容回退旧 ConnectRPC 路径
						fallbackToConnectRpc = true;
						break;
					} catch (forkErr) {
						const msg = forkErr instanceof Error ? forkErr.message : String(forkErr);
						lastForkError = msg;
						if (attempt < retryDelaysMs.length && /run state not found/i.test(msg)) {
							if (attempt === 0) {
								await ensureSessionResumed();
							}
							await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
							continue;
						}
						// 仅在明确不支持 session/fork 方法时回退旧 ConnectRPC 路径；
						// 其余错误（含 step_index out of bounds、普通业务 unsupported model 等）一律 fail-closed，避免假回滚或吞错
						if (/-32601|method not found|session\/fork.*not supported|not implemented/i.test(msg)) {
							fallbackToConnectRpc = true;
							break;
						}
						console.warn(
							`[agy-acp] revertToTurn session/fork failed (sid=${sessionId}, step=${revertStepIndex}): ${msg}`,
						);
						return { ok: false, reason: `session/fork 失败：${msg}` };
					}
				}
			}

			if (!fallbackToConnectRpc) {
				return {
					ok: false,
					reason: lastForkError ? `session/fork 失败：${lastForkError}` : "session/fork 未返回新会话 ID",
				};
			}

			// 2. 兼容回退路径：旧版 agy (<1.6.0) 不支持 session/fork 时，走本地 ConnectRPC RevertToCascadeStep
			const pid = proc.pid;
			if (!pid) {
				return { ok: false, reason: "未获取到 agy acp 进程 PID" };
			}

			let port = await this.discoverConnectRpcPort(pid);
			if (!port) {
				await ensureSessionResumed();
				port = await this.discoverConnectRpcPort(pid);
			}
			if (!port) {
				if (this.connectRpcCsrfBlockedPid === pid) {
					return {
						ok: false,
						reason: `进程 PID=${pid} 的本地 ConnectRPC 已开启 CSRF 鉴权（agy 1.6.0+ 已禁止外部直连），且 session/fork 未返回新会话`,
					};
				}
				return { ok: false, reason: `未探测到进程 PID=${pid} 的明文 ConnectRPC 端口` };
			}

			const callRevert = () =>
				fetch(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/RevertToCascadeStep`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						cascadeId: sessionId,
						stepIndex: revertStepIndex,
						conversationOnly: true,
					}),
					signal: AbortSignal.timeout(5000),
				});

			let res = await callRevert();
			let errBody = res.status !== 200 ? await res.text().catch(() => "") : "";
			// 若底层仍提示 run state not found（如大历史会话刚 resume 后异步注册尚未就绪），短暂退避并重试
			for (
				let attempt = 0;
				attempt < retryDelaysMs.length && res.status !== 200 && errBody.includes("run state not found");
				attempt++
			) {
				if (attempt === 0) {
					await ensureSessionResumed();
				}
				await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
				res = await callRevert();
				errBody = res.status !== 200 ? await res.text().catch(() => "") : "";
			}
			if (res.status !== 200) {
				// 底层 cascade 已截断时（如回滚后未发新消息覆盖 transcript.jsonl 旧尾部），
				// RevertToCascadeStep 会返回 step_index out of bounds；静默刷新游标后按成功处理
				if (errBody.includes("step_index out of bounds")) {
					console.warn(
						`[agy-acp] RevertToCascadeStep step_index=${revertStepIndex} out of bounds for ${sessionId}, syncing cursor via session/load`,
					);
					try {
						await this.reloadSessionCursorSilently(proc, sessionId);
					} catch (loadErr) {
						// 底层 cascade 已被裁剪，只是游标没刷新成功：标记 mutated 让上层继续截断本地并解绑重建上下文
						const msg = loadErr instanceof Error ? loadErr.message : String(loadErr);
						console.warn(`[agy-acp] revertToTurn session/load after out-of-bounds failed (sid=${sessionId}): ${msg}`);
						return { ok: false, reason: msg, mutated: true };
					}
					return { ok: true };
				}
				console.warn(
					`[agy-acp] RevertToCascadeStep returned HTTP ${res.status} (sid=${sessionId}, step=${revertStepIndex}, pid=${pid}, port=${port}): ${errBody}`,
				);
				return {
					ok: false,
					reason: `RevertToCascadeStep 返回 HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ""}`,
				};
			}

			// 关键：回滚 200 后必须紧接着向当前 ACP 子进程发送 session/load 刷新游标，并静默抑制历史重放通知
			try {
				await this.reloadSessionCursorSilently(proc, sessionId);
			} catch (loadErr) {
				// 底层历史已回滚成功，仅游标刷新失败：标记 mutated 让上层继续截断本地并解绑重建上下文
				const msg = loadErr instanceof Error ? loadErr.message : String(loadErr);
				console.warn(`[agy-acp] revertToTurn session/load failed (sid=${sessionId}): ${msg}`);
				return { ok: false, reason: msg, mutated: true };
			}
			return { ok: true };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.warn("[agy-acp] revertToTurn failed:", msg);
			return { ok: false, reason: msg };
		}
	}

	/**
	 * 静默重载会话游标并抑制历史重放通知（供回滚成功或底层已截断越界后对齐状态使用）
	 */
	private async reloadSessionCursorSilently(proc: ChildProcess, sessionId: string): Promise<void> {
		this.suppressReplaySessionIds.add(sessionId);
		try {
			// 透传系统提示词 _meta，防止 agy-quick 等极简模式回滚重载后丢失 OS/CWD/AGENTS.md 导致前缀缓存失效
			const sessionMeta = this.buildSystemPromptMeta();
			await this.sendRpc(proc, "session/load", {
				sessionId,
				cwd: this.cwd,
				mcpServers: this.getMcpServers(),
				...(sessionMeta ? { _meta: sessionMeta } : {}),
			});
		} finally {
			this.suppressReplaySessionIds.delete(sessionId);
		}
		this.activeSessionId = sessionId;
		this.loadedSessions.set(sessionId, { cwd: this.cwd, modelId: "", effort: "" });
	}

	/**
	 * 通过 AGY ACP 原生 session/fork 从现有会话分叉出独立新会话，保留完整上下文与前缀缓存
	 */
	override async forkSession(sessionId: string, _atEntryId?: number): Promise<string> {
		const sid = typeof sessionId === "string" ? sessionId.trim() : "";
		if (!sid) return "";
		try {
			const proc = await this.ensureAcpReady();
			// MCP 服务列表与系统提示词 _meta 在 resume/fork 间共享，避免重复读盘与前缀漂移
			const mcpServers = this.getMcpServers();
			const sessionMeta = this.buildSystemPromptMeta();
			const metaField = sessionMeta ? { _meta: sessionMeta } : {};
			// 未加载过的会话先预 resume，确保 session/fork 时底层 run state 已就绪；预 resume 失败不阻断后续 fork
			if (!this.loadedSessions.has(sid)) {
				try {
					await this.sendRpc(proc, "session/resume", { sessionId: sid, cwd: this.cwd, mcpServers, ...metaField });
					this.loadedSessions.set(sid, { cwd: this.cwd, modelId: "", effort: "" });
				} catch (resumeErr) {
					console.warn("[agy-acp] forkSession pre-resume failed:", resumeErr);
				}
			}
			const res = await this.sendRpc<{ sessionId?: string }>(proc, "session/fork", {
				sessionId: sid,
				cwd: this.cwd,
				mcpServers,
				...metaField,
			});
			const newSid = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
			if (!newSid) return "";
			this.activeSessionId = newSid;
			this.loadedSessions.set(newSid, { cwd: this.cwd, modelId: "", effort: "" });
			AgyAcpDriver.recordForkSource(newSid, sid, Number.POSITIVE_INFINITY);
			return newSid;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.warn("[agy-acp] forkSession failed:", msg);
			return "";
		}
	}

	/**
	 * 不中断当前生成，通过官方 ACP 并发 session/prompt 向进行中的会话注入插队消息。
	 * agy acp 1.5.27+ 原生支持会话内并发 session/prompt（内部通过 Lease.Steer 接管当前 turn），
	 * 走官方 ACP 路径可完整保留 CLI cascadeConfig（含 <cli_overrides>），避免直连 SendUserCascadeMessage 丢失系统提示前缀导致缓存失效。
	 */
	override async steerTurn(
		sessionId: string,
		text: string,
		attachments?: PromptAttachment[],
	): Promise<{ ok: boolean; reason?: string }> {
		if (!sessionId) {
			return { ok: false, reason: "缺少 sessionId" };
		}
		const proc = this.activeProcess;
		if (!proc || proc.exitCode !== null) {
			return { ok: false, reason: "Antigravity ACP 进程未运行" };
		}
		const turn = this.activeTurns.get(sessionId);
		if (!turn || turn.aborted || turn.completed) {
			return { ok: false, reason: "当前会话没有运行中的轮次" };
		}
		const promptBlocks = this.buildPromptBlocks(text, attachments);
		const effectiveText = promptBlocks[0]?.type === "text" ? (promptBlocks[0].text ?? "") : "";
		const hasImage = promptBlocks.some((b) => b.type === "image");
		if (!effectiveText.trim() && !hasImage) {
			return { ok: false, reason: "插队消息不能为空" };
		}

		const prevPromptRpcId = turn.promptRpcId;
		const nextPromptRpcId = this.nextRpcId;
		// 在发出新 session/prompt 之前切换 promptRpcId，确保旧 RPC 立即被 steer 接管返回时不会被误判为整轮结束
		turn.promptRpcId = nextPromptRpcId;
		// 快照当前已展示的流式正文，拦截底层在旧 RPC 结束前重放的重复 agent_message_chunk
		if (turn.currentTextBuf) {
			turn.steerReplayBase = turn.currentTextBuf;
			turn.steerReplayCursor = 0;
		}

		let settled = false;
		let syntheticEmitted = false;
		let prevRpcResolved = prevPromptRpcId === undefined;
		let steerRejected = false;
		let settleTimer: ReturnType<typeof setTimeout> | null = null;
		let resolveAck!: (result: { ok: boolean; reason?: string }) => void;
		const ackPromise = new Promise<{ ok: boolean; reason?: string }>((resolve) => {
			resolveAck = resolve;
		});

		const emitSyntheticSteer = () => {
			if (syntheticEmitted || turn.aborted || turn.completed) return;
			syntheticEmitted = true;
			clearSteerTailTimer(turn);
			if (prevPromptRpcId !== undefined) {
				turn.steerAcceptCallbacks?.delete(prevPromptRpcId);
			}
			turn.steerReplayBase = "";
			turn.steerReplayCursor = 0;
			turn.currentTextBuf = "";
			turn.segmentHasOutput = false;
			turn.inTextBlock = false;
			turn.lastEmittedSteerPendingOutput = true;
			// 官方 ACP 并发 session/prompt 不会回推 user_message_chunk，主动合成以消费前端插队气泡并插入正式 user 消息；
			// 无正文仅带附件（图片或文件引用）时使用统一占位文本触发上层按已提交 steer 匹配，正式气泡仍沿用原空文本并保留附件卡片
			const hasAttachments = (attachments?.length ?? 0) > 0;
			const syntheticText = text.trim() ? text : hasImage ? "[图片]" : hasAttachments ? "[附件]" : effectiveText;
			if (syntheticText && turn.sink?.onUserMessageChunk) {
				turn.pendingSynthesizedSteers ??= [];
				turn.pendingSynthesizedSteers.push(syntheticText.trim());
				turn.sink.onUserMessageChunk(syntheticText);
			}
		};

		const finishAck = (result: { ok: boolean; reason?: string }) => {
			if (settled) return;
			settled = true;
			if (settleTimer) {
				clearTimeout(settleTimer);
				settleTimer = null;
			}
			if (!result.ok) {
				if (prevPromptRpcId !== undefined) {
					turn.steerAcceptCallbacks?.delete(prevPromptRpcId);
				}
				turn.steerReplayBase = "";
				turn.steerReplayCursor = 0;
			} else if (prevPromptRpcId === undefined) {
				emitSyntheticSteer();
			}
			resolveAck(result);
		};

		if (prevPromptRpcId !== undefined) {
			turn.steerAcceptCallbacks ??= new Map();
			// 等上一轮 RPC 真正返回（吐完尾帧或被 Lease.Steer 接管）后再封口落位用户气泡，避免 150ms 提前劈开正在输出的回复；
			// 若旧 RPC 返回时当前段尚未有任何输出，或仍处于流式正文块内（底层 Lease.Steer 可能在旧正文吐完前先 resolve 旧 RPC），
			// 先延后到旧正文吐完、新段（思考/工具调用）切换或新 RPC 结束兜底时再落位，避免插话气泡跑到旧回复前面或从中间劈开旧正文
			turn.steerAcceptCallbacks.set(prevPromptRpcId, () => {
				prevRpcResolved = true;
				finishAck({ ok: true });
				const textTailIdle =
					Boolean(turn.segmentHasOutput && turn.inTextBlock) &&
					Date.now() - (turn.lastTextChunkAt ?? 0) >= STEER_TAIL_SETTLE_MS;
				if (
					(turn.segmentHasOutput && !turn.inTextBlock) ||
					(!turn.segmentHasOutput && turn.lastEmittedSteerPendingOutput) ||
					textTailIdle
				) {
					emitSyntheticSteer();
				} else {
					turn.deferredSteers ??= [];
					turn.deferredSteers.push(emitSyntheticSteer);
					if (turn.segmentHasOutput && turn.inTextBlock) {
						armSteerTailTimer(turn);
					}
				}
			});
		}

		// 若服务端在短确认窗内既未报错也未提前返回旧 RPC，仅确认已受理（不提前合成 user_message_chunk）
		settleTimer = setTimeout(() => finishAck({ ok: true }), 150);
		settleTimer.unref?.();

		const steerPromise = this.sendRpc<AcpPromptResponse>(
			proc,
			"session/prompt",
			{
				sessionId,
				prompt: promptBlocks,
			},
			0,
		);

		steerPromise.then(
			() => {
				// 若 steer 回合结束时旧 RPC 回调仍未触发，兜底确保 user 气泡已合成再由 bindPromptRpc 完成收尾
				finishAck({ ok: true });
				emitSyntheticSteer();
			},
			(err) => {
				const msg = err instanceof Error ? err.message : String(err);
				// 1) 旧 RPC 尚未交棒（含 150ms 确认窗内或迟到拒绝）：撤销本次 steer 并回滚 promptRpcId，不杀整轮；
				// 2) 旧 RPC 已交棒，但新 steer 尚未产出任何实质输出就被拒绝：按迟到拒绝降级，通知上层重排队并正常收尾前段，避免把已完成的前段标成整轮失败
				const noNewSegmentOutput = !syntheticEmitted || !turn.segmentHasOutput;
				if (!settled || !prevRpcResolved || (prevRpcResolved && noNewSegmentOutput)) {
					steerRejected = true;
					if (prevRpcResolved && !syntheticEmitted && turn.deferredSteers?.length) {
						const idx = turn.deferredSteers.indexOf(emitSyntheticSteer);
						if (idx >= 0) turn.deferredSteers.splice(idx, 1);
						if (turn.deferredSteers.length === 0) clearSteerTailTimer(turn);
					}
					if (!prevRpcResolved && turn.promptRpcId === nextPromptRpcId) {
						turn.promptRpcId = prevPromptRpcId;
					}
					if (prevPromptRpcId !== undefined) {
						turn.steerAcceptCallbacks?.delete(prevPromptRpcId);
					}
					turn.steerReplayBase = "";
					turn.steerReplayCursor = 0;
					console.warn("[agy-acp] steerTurn session/prompt rejected:", msg);
					if (!settled) {
						finishAck({ ok: false, reason: msg });
					} else {
						turn.sink?.onSteerRejected?.(text, msg);
						// 旧 RPC 已交棒且无更新的 steer 接管时，旧 RPC 不会再触发收尾，此处按前段已累加用量正常结束本轮
						if (prevRpcResolved && turn.promptRpcId === nextPromptRpcId && !turn.aborted && !turn.completed) {
							turn.completed = true;
							const acc = turn.accumulatedUsage;
							turn.sink?.onTurnComplete({
								usage: acc
									? {
											inputTokens: acc.inputTokens,
											outputTokens: acc.outputTokens,
											cacheReadTokens: acc.cacheReadTokens,
										}
									: undefined,
								contextTokens: (turn.contextTokens ?? 0) > 0 ? turn.contextTokens : undefined,
								contextWindow: (turn.contextWindow ?? 0) > 0 ? turn.contextWindow : undefined,
								model: turn.model,
								stopReason: "end_turn",
							});
							turn.resolve?.();
						}
					}
				}
			},
		);

		this.bindPromptRpc(turn, nextPromptRpcId, steerPromise, () => steerRejected);
		return ackPromise;
	}

	getContextWindow(): number | undefined {
		return this.lastContextWindow > 0 ? this.lastContextWindow : undefined;
	}

	/** 设置当前会话追加到 Antigravity 原生系统提示词末尾的自定义指令 */
	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = appendix.trim();
	}

	/** 构造官方 ACP `_meta.antigravity.systemPrompt.append` 载荷（无追加内容时返回 undefined） */
	private buildSystemPromptMeta(overridePrompt?: string): Record<string, unknown> | undefined {
		const isQuickAskMode = Boolean(this.quickAskDir || this.extraArgs.includes(AGY_QUICK_ASK_AGENT_NAME));
		const base = (typeof overridePrompt === "string" ? overridePrompt : this.systemPromptAppendix).trim();
		// 极简模式（quick-ask）会通过 excludeDefaultComponents 剔除默认 <user_information>、项目 AGENTS.md 与 <mcp_servers>，
		// 仅在主会话路径补注 OS、当前工作目录、项目级 AGENTS.md 与已启用的 <mcp_servers> 清单（临时会话显式传 overridePrompt 时不补注）。
		const quickParts =
			typeof overridePrompt !== "string" && isQuickAskMode ? buildAgyQuickAskPromptParts(this.cwd) : [];
		const append = [...quickParts, base].filter(Boolean).join("\n\n");
		if (!append) return undefined;
		return {
			antigravity: {
				systemPrompt: { append },
			},
		};
	}

	override async listModels(): Promise<Array<{ id: string; name: string }>> {
		return listAgyModels({ id: this.id, executablePath: this.executablePath });
	}

	/**
	 * 返回供 Web UI `/` 自动补全展示的 ACP 原生命令与技能
	 */
	override async getSlashCommands(): Promise<SlashCommandInfo[]> {
		const list: SlashCommandInfo[] = [
			{
				name: "usage",
				description: "查看当前 Antigravity 模型配额与重置时间",
				descriptionEn: "Show current Antigravity model quota & reset times",
				source: "builtin",
			},
		];
		for (const [name, desc] of this.nativeSlashCommands) {
			if (PI_OWNED_SLASH.has(name)) continue;
			list.push({
				name,
				description: desc.zh || desc.en || "Antigravity ACP 原生命令",
				descriptionEn: desc.en || desc.zh || "Antigravity ACP command",
				source: "extension",
			});
		}
		return list;
	}

	/**
	 * 处理 /usage 等本地快速查询斜杠命令
	 */
	override async execSlashCommand(name: string, args: string, context?: AgySlashCommandContext): Promise<boolean> {
		return execAgySlashCommand({ executablePath: this.executablePath, cwd: this.cwd }, name, args, context);
	}

	/**
	 * 声明哪些斜杠命令由 agy acp 原生解析执行（跳过 pi-web-ui 本地拦截）
	 */
	override handlesNativeSlashCommand(name: string): boolean {
		if (PI_OWNED_SLASH.has(name)) return false;
		return this.nativeSlashCommands.has(name);
	}

	override consumeSlashCommandsChanged(): boolean {
		const changed = this.slashCommandsChanged;
		this.slashCommandsChanged = false;
		return changed;
	}

	noteSessionId(sessionId: unknown, sink: AgentEventSink | null): void {
		if (typeof sessionId !== "string" || !sessionId || sessionId === this.activeSessionId) return;
		this.activeSessionId = sessionId;
		sink?.onSessionStarted?.(sessionId);
	}

	buildPrompt(prompt: string, attachments?: PromptAttachment[]): string {
		return buildAgyPrompt(prompt, attachments);
	}

	/** 构造发送给 ACP session/prompt 的内容块（支持内联图片与其余附件说明） */
	buildPromptBlocks(prompt: string, attachments?: PromptAttachment[]): AcpContentBlock[] {
		const notes: string[] = [];
		const imageBlocks: AcpContentBlock[] = [];
		for (const att of attachments ?? []) {
			const image = decodeInlineImage(att);
			if (image) {
				imageBlocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
				continue;
			}
			const note = describeCliAttachment(att);
			if (note) {
				notes.push(note);
			}
		}
		const effectivePrompt = notes.length > 0 ? `${prompt}\n\n[Attachments]\n${notes.join("\n")}` : prompt;
		return [{ type: "text", text: effectivePrompt }, ...imageBlocks];
	}

	hasLiveProcess(): boolean {
		return Boolean(this.activeProcess && this.activeProcess.exitCode === null && !this.activeProcess.killed);
	}

	clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	scheduleIdleTimer(): void {
		this.clearIdleTimer();
		touchPersistentEngine(this, {
			isBusy: () => this.hasActiveTurn(),
			stop: () => this.stopPersistentProcess(),
		});
		const timeoutMs = getEngineIdleTimeoutMs();
		if (timeoutMs <= 0) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			if (!this.hasActiveTurn()) {
				this.stopPersistentProcess();
			}
		}, timeoutMs);
		this.idleTimer.unref?.();
	}

	/**
	 * 清理当前所有未完成的 RPC 请求与常驻 ACP 子进程
	 */
	stopPersistentProcess(): void {
		this.closingProcess = true;
		this.clearIdleTimer();
		unregisterPersistentEngine(this);
		const proc = this.activeProcess;
		this.activeProcess = null;
		this.activeSpawnCwd = null;
		this.initPromise = null;
		this.activeProxyKey = "";
		this.activeSkipPermissions = true;
		this.activeGeminiRouteKey = "";
		this.loadedSessions.clear();
		this.mainTurnSessionId = null;
		this.connectRpcPid = null;
		this.connectRpcPort = null;
		this.connectRpcCsrfBlockedPid = null;
		this.agentVersion = null;
		this.connectRpcDiscovering = null;
		this.suppressReplaySessionIds.clear();
		this.pendingElicitations.clear();
		this.completedElicitationOutputs.clear();
		this.pendingPermissions.clear();

		// 未完成的 RPC 统一由传输底座批量拒绝，避免回合永久挂起
		this.rpc.rejectAllPending("Antigravity ACP 进程已停止");

		for (const turn of this.activeTurns.values()) {
			turn.resolve?.();
		}
		this.activeTurns.clear();

		if (!proc) return;
		try {
			if (proc.stdin && !proc.stdin.destroyed) {
				proc.stdin.end();
			}
		} catch (error) {
			agyAcpLog.debug("agy_acp.process.stdin_end_failed", {
				pid: proc.pid,
				error: error instanceof Error ? error.message : String(error),
			});
		}

		const killTimer = setTimeout(() => {
			try {
				// 以 exitCode/signalCode 判定进程是否真正退出，避免 proc.killed 提前短路兜底
				if (proc.exitCode === null && proc.signalCode === null) {
					if (process.platform === "win32") {
						if (proc.pid !== undefined) {
							killPidTree(proc.pid);
						}
					} else if (proc.pid !== undefined) {
						try {
							process.kill(-proc.pid, "SIGTERM");
						} catch {
							proc.kill("SIGTERM");
						}
					} else {
						proc.kill("SIGTERM");
					}
					agyAcpLog.info("agy_acp.process.kill_term", { pid: proc.pid });
					if (process.platform !== "win32") {
						const forceKillTimer = setTimeout(() => {
							try {
								if (proc.exitCode === null && proc.signalCode === null) {
									if (proc.pid !== undefined) {
										try {
											process.kill(-proc.pid, "SIGKILL");
										} catch {
											proc.kill("SIGKILL");
										}
									} else {
										proc.kill("SIGKILL");
									}
									agyAcpLog.warn("agy_acp.process.kill_force", { pid: proc.pid });
								}
							} catch (error) {
								agyAcpLog.warn("agy_acp.process.kill_failed", {
									pid: proc.pid,
									error: error instanceof Error ? error.message : String(error),
								});
							}
						}, 1500);
						forceKillTimer.unref?.();
					}
				}
			} catch {}
		}, 1500);
		killTimer.unref?.();
	}

	/**
	 * 向常驻 ACP 进程发送 JSON-RPC 通知（无须等待响应）
	 */
	sendNotification(proc: ChildProcess | null, method: string, params?: Record<string, unknown>): void {
		this.rpc.sendNotification(proc, method, params);
	}

	/**
	 * 向常驻 ACP 进程发送 JSON-RPC 请求并等待响应（超时/清理语义见 AcpStdioRpc.sendRpc）
	 */
	sendRpc<T = unknown>(
		proc: ChildProcess | null,
		method: string,
		params?: Record<string, unknown>,
		timeoutMs?: number,
	): Promise<T> {
		return this.rpc.sendRpc<T>(proc, method, params, timeoutMs);
	}

	/**
	 * 确保常驻 ACP 子进程已启动并完成 initialize 握手
	 */
	async ensureAcpReady(targetModel?: string): Promise<ChildProcess> {
		const proxyCfg = await resolveAgyProxyEnv();
		const skipPermissions = agyUsesSkipPermissions(this.permissionMode);
		const geminiRoute = resolveAgyGeminiRoute(stripAgyEnginePrefix(targetModel ?? this.currentModel));
		const existing = this.activeProcess;
		const canReuseWhileBusy = this.hasActiveTurn();
		if (
			existing &&
			existing.exitCode === null &&
			!existing.killed &&
			existing.stdin?.writable &&
			this.initPromise &&
			this.activeSpawnCwd === this.cwd &&
			this.activeProxyKey === proxyCfg.proxyKey &&
			(canReuseWhileBusy || this.activeSkipPermissions === skipPermissions) &&
			(canReuseWhileBusy || this.activeGeminiRouteKey === geminiRoute.routeKey)
		) {
			await this.initPromise;
			if (
				this.activeProcess === existing &&
				existing.exitCode === null &&
				this.activeSpawnCwd === this.cwd &&
				this.activeProxyKey === proxyCfg.proxyKey &&
				(this.hasActiveTurn() || this.activeSkipPermissions === skipPermissions) &&
				(this.hasActiveTurn() || this.activeGeminiRouteKey === geminiRoute.routeKey)
			) {
				return existing;
			}
		}
		if (existing) {
			this.stopPersistentProcess();
		}

		// 按所选模型分流：官方模型走默认 `.gemini`，开启双路且选 magpie 模型时切 `--gemini-dir .gemini-magpie`
		const args = buildAgyAcpSpawnArgs(this.cwd, {
			skipPermissions,
			extraArgs: this.extraArgs,
			quickAskDir: this.quickAskDir,
			geminiDir: geminiRoute.geminiDir,
		});
		const launch = resolveEngineCliLaunch("agy", {
			executablePath: this.executablePath,
			cwd: this.cwd,
		});
		const proc = spawnChild({
			cmd: launch.file,
			args: [...launch.args, ...args],
			cwd: this.cwd,
			inheritEnv: proxyCfg.env,
			keepColor: true,
		}).child;

		this.activeProcess = proc;
		this.closingProcess = false;
		this.activeSpawnCwd = this.cwd;
		this.activeProxyKey = proxyCfg.proxyKey;
		this.activeSkipPermissions = skipPermissions;
		this.activeGeminiRouteKey = geminiRoute.routeKey;
		this.activeStderr = "";

		if (proc.stdin) {
			proc.stdin.on("error", () => {});
		}

		if (proc.stdout) {
			const rl = createInterface({ input: proc.stdout, terminal: false });
			rl.on("line", (line) => {
				if (this.activeProcess !== proc) return;
				const trimmed = line.trim();
				if (!trimmed || !trimmed.startsWith("{")) return;
				let msg: AcpJsonRpcMessage;
				try {
					msg = JSON.parse(trimmed) as AcpJsonRpcMessage;
				} catch {
					agyAcpLog.debug("agy_acp.stdout.line_parse_skipped", {
						pid: proc.pid,
						length: trimmed.length,
					});
					return;
				}
				try {
					this.handleAcpMessage(proc, msg);
				} catch (err) {
					console.warn("[agy-acp] handleAcpMessage failed:", err instanceof Error ? err.message : String(err));
				}
			});
		}

		if (proc.stderr) {
			proc.stderr.on("data", (chunk: Buffer | string) => {
				if (this.activeProcess !== proc) return;
				const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
				this.activeStderr = (this.activeStderr + text).slice(-8000);
			});
		}

		proc.on("error", (err) => {
			if (this.activeProcess !== proc) return;
			console.warn(
				`[agy-acp] process error pid=${proc.pid ?? "?"} activeTurns=${this.activeTurns.size}: ${err.message}`,
			);
			for (const turn of this.activeTurns.values()) {
				if (!turn.aborted) {
					turn.sink?.onError(`Antigravity ACP 启动失败: ${err.message}`);
				}
			}
			this.stopPersistentProcess();
		});

		proc.on("close", (code, signal) => {
			if (this.activeProcess !== proc) return;
			const stderrHint = this.activeStderr.trim();
			const activeSids = Array.from(this.activeTurns.keys());
			console.warn(
				`[agy-acp] process close pid=${proc.pid ?? "?"} code=${code ?? "null"} signal=${signal ?? "none"} activeTurns=${activeSids.length}${activeSids.length ? ` sids=${activeSids.join(",")}` : ""}${stderrHint ? ` stderr=${stderrHint.slice(-300)}` : ""}`,
			);
			agyAcpLog.warn("agy_acp.process.closed", {
				pid: proc.pid,
				exitCode: code,
				signal: signal ?? null,
				activeTurns: activeSids.length,
				activeSids: activeSids.slice(0, 5),
				stderrTail: stderrHint.slice(-500),
			});
			if (code !== 0 && code !== null) {
				for (const turn of this.activeTurns.values()) {
					if (!turn.aborted && !turn.completed) {
						turn.sink?.onError(`Antigravity ACP 进程退出 (code ${code}): ${stderrHint || `Exit code ${code}`}`);
					}
				}
			}
			this.stopPersistentProcess();
		});

		this.initPromise = this.sendRpc<{ agentInfo?: { version?: unknown } }>(proc, "initialize", {
			protocolVersion: 1,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
				elicitation: { form: {} },
			},
			clientInfo: { name: "pi-web-ui", version: "1.0.0" },
		})
			.then((res) => {
				const ver = typeof res?.agentInfo?.version === "string" ? res.agentInfo.version.trim() : "";
				this.agentVersion = ver || null;
				return res;
			})
			.catch((err) => {
				if (this.activeProcess === proc) {
					this.stopPersistentProcess();
				}
				throw err;
			});

		await this.initPromise;
		// initialize 握手完成后再注册进全局常驻池，避免刚拉起尚未发 RPC 时被淘汰逻辑误杀，
		// 同时 isBusy 走 hasActiveTurn()（含 pendingPromptPrepares），防止准备阶段被其它会话淘汰。
		if (this.activeProcess === proc) {
			touchPersistentEngine(this, {
				isBusy: () => this.hasActiveTurn(),
				stop: () => this.stopPersistentProcess(),
			});
		}
		return proc;
	}

	/**
	 * 处理来自 ACP Server 的 JSON-RPC 响应、流式通知和权限请求
	 */
	handleAcpMessage(proc: ChildProcess, msg: AcpJsonRpcMessage): void {
		// 1. JSON-RPC 响应（匹配待处理请求）
		if (msg.id !== undefined && msg.method === undefined) {
			this.rpc.handleResponse(msg);
			return;
		}

		// 2. Agent 发起的客户端请求（工具权限审批 / 交互式提问）
		if (msg.method && msg.id !== undefined) {
			if (msg.method === "session/request_permission") {
				this.handlePermissionRequest(proc, msg.id, msg.params);
				return;
			}
			if (msg.method === "elicitation/create") {
				this.handleElicitationCreate(proc, msg.id, msg.params);
				return;
			}
			// 未知的 server->client 请求必须回写 JSON-RPC -32601，防止引擎永久等待
			this.rpc.sendErrorResponse(proc, msg.id, -32601, `Method not supported: ${msg.method}`);
			return;
		}

		// 3. 流式通知 session/update
		if (msg.method === "session/update" && msg.params?.update) {
			const update = msg.params.update;
			// 先处理与单个回合无关的会话级命令列表更新（常在 session/new 或 session/resume 时推送）
			if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
				this.updateNativeSlashCommands(update.availableCommands);
				return;
			}
			// 会话标题生成往往在主回合结束后才完成并推送，需在 activeTurns 检查前处理
			if (update.sessionUpdate === "session_info_update") {
				const sid = typeof msg.params.sessionId === "string" ? msg.params.sessionId.trim() : "";
				const title = typeof update.title === "string" ? update.title.trim() : "";
				if (sid && title && !this.suppressReplaySessionIds.has(sid)) {
					this.sessionTitleListener?.(sid, title);
				}
				return;
			}
			const sid = msg.params.sessionId;
			if (sid && this.suppressReplaySessionIds.has(sid)) {
				return;
			}
			let turn = sid ? this.activeTurns.get(sid) : undefined;
			if (!turn && !sid && this.activeTurns.size === 1) {
				turn = this.activeTurns.values().next().value;
			}
			if (!turn || turn.aborted) return;
			this.dispatchSessionUpdate(update, turn);
		}
	}

	/**
	 * 将 ACP elicitation/create 表单请求转换为 pi-web-ui 原生问卷弹窗请求，并在无前端支持时回退错误让 agy 降级
	 */
	/**
	 * 处理 ACP session/request_permission：
	 * - 非 autoPick 模式下不再静默放行兜底，只要存在前端审批通道就弹出审批卡；
	 * - 无审批通道（如后台/已中断回合）时返回 cancelled，既不偷偷放行也不让进程挂起；
	 * - 仅 autoPick 模式沿用自动回复 allow 行为。
	 */
	private handlePermissionRequest(
		proc: ChildProcess,
		rpcId: number | string,
		params: AcpJsonRpcMessage["params"],
	): void {
		const options = Array.isArray(params?.options) ? params.options : [];
		const writeOutcome = (outcome: Record<string, unknown>) => {
			this.rpc.sendResponse(proc, rpcId, { outcome });
		};

		if (this.permissionMode === "autoPick") {
			const allowOpt = pickAgyAllowOnceOption(options);
			if (allowOpt?.optionId) {
				writeOutcome({ outcome: "selected", optionId: allowOpt.optionId });
			} else {
				console.warn("[agy-acp] autoPick missing allow_once/allow option:", JSON.stringify(options));
				writeOutcome({ outcome: "cancelled" });
			}
			return;
		}

		const sid = params?.sessionId || this.activeSessionId || "";
		let turn = sid ? this.activeTurns.get(sid) : undefined;
		if (!turn && this.activeTurns.size === 1) {
			turn = this.activeTurns.values().next().value;
		}
		const sink = turn && !turn.aborted ? turn.sink : undefined;
		if (sink?.supportsApproval === true && typeof sink.onApprovalRequest === "function") {
			const toolCall = params?.toolCall;
			const callId = toolCall?.toolCallId || params?.toolCallId || "";
			const cachedMeta = callId ? turn?.toolCallMeta?.get(callId) : undefined;
			const toolName =
				(typeof toolCall?.title === "string" && toolCall.title.trim()) ||
				(typeof toolCall?.name === "string" && toolCall.name.trim()) ||
				cachedMeta?.name ||
				(typeof toolCall?.kind === "string" && toolCall.kind.trim()) ||
				"tool";
			const raw = toolCall?.rawInput ?? toolCall?.input ?? toolCall?.args ?? cachedMeta?.args;
			const paramsObj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
			const requestId = `agyperm:${++AgyAcpDriver.globalPermissionSeq}`;
			this.pendingPermissions.set(requestId, { proc, rpcId, options, toolName });
			sink.onApprovalRequest(requestId, toolName, paramsObj, {
				suggestions: options,
				disableEdit: true,
			});
			return;
		}

		// 无前端审批通道（如后台/无人值守/已中断回合）：拒绝隐式放行，回 cancelled 避免挂起
		writeOutcome({ outcome: "cancelled" });
	}

	/**
	 * 回写前端审批卡答复（复用 tool_approval_response 通道）
	 */
	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		_editedParams?: Record<string, unknown>,
		_reason?: string,
	): Promise<boolean> {
		const entry = this.pendingPermissions.get(requestId);
		if (!entry) return false;
		this.pendingPermissions.delete(requestId);
		if (!entry.proc.stdin?.writable) return false;

		const keyOf = (o: AcpPermissionOption) => String(o.kind || o.optionId || "");
		let picked: AcpPermissionOption | undefined;
		if (decision === "deny") {
			picked =
				entry.options.find((o) => /^reject_once$/i.test(keyOf(o))) ??
				entry.options.find((o) => /reject|deny/i.test(keyOf(o)));
		} else {
			picked = pickAgyAllowOnceOption(entry.options);
		}

		const result = picked?.optionId
			? { outcome: { outcome: "selected", optionId: picked.optionId } }
			: { outcome: { outcome: "cancelled" } };
		if (decision !== "deny" && !picked?.optionId) {
			console.warn("[agy-acp] respondApproval missing allow option:", JSON.stringify(entry.options));
		}
		// stdin 可写性已在入口校验；写入异常由传输底座静默兜底，这里只需回执已回写
		this.rpc.sendResponse(entry.proc, entry.rpcId, result);
		return true;
	}

	private handleElicitationCreate(
		proc: ChildProcess,
		rpcId: number | string,
		params: AcpJsonRpcMessage["params"],
	): void {
		const fallbackError = (message: string) => {
			this.rpc.sendErrorResponse(proc, rpcId, -32601, message);
		};

		const sid = params?.sessionId;
		let turn = sid ? this.activeTurns.get(sid) : undefined;
		if (!turn && !sid && this.activeTurns.size === 1) {
			turn = this.activeTurns.values().next().value;
		}
		if (!turn || turn.aborted || !turn.sink?.supportsQuestion || !turn.sink.onQuestionRequest) {
			fallbackError("elicitation/create is not supported by the active turn sink");
			return;
		}

		const schemaProps = params?.requestedSchema?.properties;
		if (!schemaProps || typeof schemaProps !== "object") {
			fallbackError("elicitation/create missing requestedSchema.properties");
			return;
		}

		const questions: UiQuestion[] = [];
		const labelToConst = new Map<string, Map<string, string>>();
		for (const [key, prop] of Object.entries(schemaProps)) {
			if (!prop || typeof prop !== "object") continue;
			// q1_other 等自定义补充字段由 QuestionDialog 内置“其他/自定义”输入框承接，不单独拆成一道题
			if (key.endsWith("_other") && Object.prototype.hasOwnProperty.call(schemaProps, key.slice(0, -6))) {
				continue;
			}
			const isArray = prop.type === "array";
			const rawChoices: AcpElicitationChoice[] = isArray
				? (prop.items?.anyOf ??
					prop.items?.oneOf ??
					(prop.items?.enum ?? []).map((v) => ({ const: v, title: String(v) })))
				: (prop.oneOf ?? prop.anyOf ?? (prop.enum ?? []).map((v) => ({ const: v, title: String(v) })));

			const options: UiQuestionOption[] = [];
			const optMap = new Map<string, string>();
			for (const c of rawChoices) {
				const constVal = c.const !== undefined ? String(c.const) : String(c.title ?? "");
				const rawTitle = typeof c.title === "string" && c.title.trim() ? c.title.trim() : constVal;
				if (!rawTitle) continue;
				const recommended = /\(Recommended\)/i.test(rawTitle);
				const label = recommended ? rawTitle.replace(/\s*\(Recommended\)\s*/gi, " ").trim() || rawTitle : rawTitle;
				optMap.set(label, constVal);
				options.push({
					label,
					...(c.description ? { description: c.description } : {}),
					...(recommended ? { recommended: true } : {}),
				});
			}
			labelToConst.set(key, optMap);
			questions.push({
				id: key,
				question: (typeof prop.title === "string" && prop.title.trim()) || key,
				...(typeof prop.description === "string" && prop.description.trim() ? { detail: prop.description.trim() } : {}),
				...(options.length > 0 ? { options } : {}),
				...(isArray ? { multiSelect: true } : {}),
			});
		}

		if (questions.length === 0) {
			fallbackError("elicitation/create produced empty questions");
			return;
		}

		const requestId = `elicit-${++AgyAcpDriver.globalElicitSeq}-${String(rpcId)}`;
		this.pendingElicitations.set(requestId, {
			proc,
			rpcId,
			toolCallId: params?.toolCallId,
			schemaProps,
			labelToConst,
		});
		turn.sink.onQuestionRequest(requestId, questions, {
			toolCallId: params?.toolCallId,
			message: params?.message,
		});
	}

	/**
	 * 将前端问卷答案回写为 ACP elicitation/create JSON-RPC 响应，恢复模型继续执行
	 */
	override async respondQuestion(
		requestId: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		_cancelReason?: string,
	): Promise<boolean> {
		const entry = this.pendingElicitations.get(requestId);
		if (!entry) return false;
		this.pendingElicitations.delete(requestId);
		if (!entry.proc.stdin?.writable) return false;

		if (cancelled) {
			if (entry.toolCallId) {
				const reasonLine = _cancelReason?.trim() ? `\n附言: ${_cancelReason.trim()}` : "";
				this.completedElicitationOutputs.set(entry.toolCallId, {
					output: `User cancelled${reasonLine}`,
					isError: true,
				});
			}
			this.rpc.sendResponse(entry.proc, entry.rpcId, { action: "cancel" });
			return true;
		}

		const content: Record<string, unknown> = {};
		const answerMap = new Map(answers.map((a) => [a.id, a]));
		const summaryLines: string[] = [];
		for (const [key, prop] of Object.entries(entry.schemaProps)) {
			if (key.endsWith("_other") && Object.prototype.hasOwnProperty.call(entry.schemaProps, key.slice(0, -6))) {
				continue;
			}
			const ans = answerMap.get(key);
			if (!ans) continue;
			const optMap = entry.labelToConst.get(key);
			const selectedLabels = (ans.selected ?? []).filter((s) => typeof s === "string" && s.trim().length > 0);
			const mapped = selectedLabels.map((sel) => optMap?.get(sel) ?? sel);
			const customText = typeof ans.custom === "string" ? ans.custom.trim() : "";
			const hasOtherField = Object.prototype.hasOwnProperty.call(entry.schemaProps, `${key}_other`);

			const selText = selectedLabels.length > 0 ? selectedLabels.join(", ") : "(no selection)";
			const customSuffix = customText ? ` (wrote: ${customText})` : "";
			summaryLines.push(`${key}: ${selText}${customSuffix}`);

			if (prop.type === "array") {
				if (mapped.length > 0) content[key] = mapped;
				if (customText && hasOtherField) content[`${key}_other`] = customText;
			} else {
				if (mapped.length > 0) {
					content[key] = mapped[0];
				} else if (customText && !hasOtherField) {
					content[key] = customText;
				}
				if (customText && hasOtherField) {
					content[`${key}_other`] = customText;
				}
			}
		}
		if (entry.toolCallId && summaryLines.length > 0) {
			this.completedElicitationOutputs.set(entry.toolCallId, {
				output: summaryLines.join("\n"),
				isError: false,
			});
		}

		this.rpc.sendResponse(entry.proc, entry.rpcId, { action: "accept", content });
		return true;
	}

	/**
	 * 注册会话标题变更监听（由 ACP session_info_update 异步推送触发）
	 */
	onSessionTitleUpdate(listener: (sessionId: string, title: string) => void): void {
		this.sessionTitleListener = listener;
	}

	/**
	 * 根据 ACP 服务端推送更新原生斜杠命令缓存，并保留预置中文说明
	 */
	updateNativeSlashCommands(commands: AcpSlashCommandEntry[]): void {
		const nextMap = new Map<string, { zh: string; en: string }>();
		const presetZh = new Map<string, string>(DEFAULT_ACP_SLASH_COMMANDS.map(([name, zh]) => [name, zh]));
		for (const cmd of commands) {
			const name = typeof cmd?.name === "string" ? cmd.name.trim() : "";
			if (!name || PI_OWNED_SLASH.has(name)) continue;
			const en = typeof cmd?.description === "string" ? cmd.description.trim() : "";
			const zh = presetZh.get(name) || en;
			nextMap.set(name, { zh, en });
		}
		// 检查可见命令集合是否发生变化
		let changed = nextMap.size !== this.nativeSlashCommands.size;
		if (!changed) {
			for (const [k, v] of nextMap) {
				const prev = this.nativeSlashCommands.get(k);
				if (!prev || prev.en !== v.en) {
					changed = true;
					break;
				}
			}
		}
		if (nextMap.size > 0) {
			this.nativeSlashCommands = nextMap;
			if (changed) {
				this.slashCommandsChanged = true;
			}
		}
	}

	/**
	 * 将 ACP session/update 事件映射为 UniversalSession sink 回调
	 */
	dispatchSessionUpdate(update: AcpSessionUpdate, turn: AcpActiveTurn): void {
		const sink = turn.sink;
		if (!sink) return;
		const kind = String(update.sessionUpdate ?? "");

		const isBoundaryEvent =
			kind === "agent_thought_chunk" || kind === "tool_call" || (kind === "agent_message_chunk" && !turn.inTextBlock);

		// 在新一轮思考/正文首片/新工具调用到来前，对账已在 transcript.jsonl 落盘完成但 ACP 漏发结束事件的旧工具
		if (isBoundaryEvent) {
			reconcilePendingAgyTools(turn);
		}

		// 在新一轮思考/正文首片/工具调用开始前检查 Hook 注入，避免在流式正文块中途插队割裂文本
		if (turn.pendingHookCheck && isBoundaryEvent) {
			const emitted = flushPendingAgyHookEvents(turn);
			// 若 transcript 落盘滞后导致首帧未扫到，不阻塞流式输出，改由阶梯异步补扫捕获并按锚点原地插回
			if (emitted === 0 && turn.transcriptPath) {
				scheduleAgyHookBackfill(turn);
			}
		}

		/** 旧正文块结束后切入新思考/新工具调用时，统一落位延后的插话气泡 */
		const flushDeferredSteersAfterText = () => {
			if (turn.inTextBlock && turn.deferredSteers && turn.deferredSteers.length > 0) {
				flushDeferredSteers(turn);
			}
		};

		if (kind === "agent_thought_chunk") {
			flushDeferredSteersAfterText();
			turn.inTextBlock = false;
			const text = !Array.isArray(update.content) ? update.content?.text : undefined;
			if (typeof text === "string" && text.length > 0) {
				turn.segmentHasOutput = true;
				turn.lastEmittedSteerPendingOutput = false;
				sink.onThinkingDelta(text);
			}
			return;
		}

		if (kind === "agent_message_chunk") {
			const text = !Array.isArray(update.content) ? update.content?.text : undefined;
			if (typeof text === "string" && text.length > 0) {
				if (turn.steerReplayBase) {
					const cursor = turn.steerReplayCursor ?? 0;
					if (turn.steerReplayBase.startsWith(text, cursor)) {
						turn.steerReplayCursor = cursor + text.length;
						if (turn.steerReplayCursor >= turn.steerReplayBase.length) {
							turn.steerReplayBase = "";
							turn.steerReplayCursor = 0;
						}
						return;
					}
					turn.steerReplayBase = "";
					turn.steerReplayCursor = 0;
				}
				turn.currentTextBuf = (turn.currentTextBuf ?? "") + text;
				turn.hadText = true;
				turn.inTextBlock = true;
				turn.segmentHasOutput = true;
				turn.lastEmittedSteerPendingOutput = false;
				turn.lastTextChunkAt = Date.now();
				if (turn.deferredSteers && turn.deferredSteers.length > 0) {
					armSteerTailTimer(turn);
				}
				sink.onTextDelta(text);
			}
			return;
		}

		if (kind === "user_message_chunk") {
			const text = Array.isArray(update.content)
				? update.content.map((item) => item?.text ?? item?.content?.text ?? "").join("")
				: update.content?.text;
			if (typeof text === "string" && text.length > 0) {
				const trimmed = text.trim();
				const pending = turn.pendingSynthesizedSteers;
				if (pending && pending.length > 0) {
					const dupIdx = pending.indexOf(trimmed);
					if (dupIdx >= 0) {
						pending.splice(dupIdx, 1);
						return;
					}
				}
				turn.currentTextBuf = "";
				turn.steerReplayBase = "";
				turn.steerReplayCursor = 0;
				turn.segmentHasOutput = false;
				turn.inTextBlock = false;
				turn.lastEmittedSteerPendingOutput = true;
				clearSteerTailTimer(turn);
				sink.onUserMessageChunk?.(text);
			}
			return;
		}

		if (kind === "tool_call") {
			// 若旧正文已吐完、新轮以工具调用开场，先落位延后的插话气泡，避免被 inTextBlock=false 吞掉后推迟到回合末尾
			flushDeferredSteersAfterText();
			turn.inTextBlock = false;
			turn.segmentHasOutput = true;
			turn.lastEmittedSteerPendingOutput = false;
			turn.currentTextBuf = "";
			turn.steerReplayBase = "";
			turn.steerReplayCursor = 0;
			const callId = String(update.toolCallId ?? `acp_call_${Date.now()}`);
			const toolName = String(update.name ?? update.title ?? "tool");
			const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;
			if (!turn.toolCallMeta) turn.toolCallMeta = new Map();
			turn.toolCallMeta.set(callId, { name: toolName, args });
			if (!turn.seenToolStarts.has(callId)) {
				flushDeferredSteersAfterText();
				turn.inTextBlock = false;
				turn.seenToolStarts.add(callId);
				sink.onToolStart(callId, toolName, args);
			}
			return;
		}

		if (kind === "tool_call_update") {
			const callId = String(update.toolCallId ?? "");
			if (!callId) return;
			const status = String(update.status ?? "");
			if (status !== "completed" && status !== "failed") {
				if (!turn.seenToolStarts.has(callId)) {
					flushDeferredSteersAfterText();
					turn.inTextBlock = false;
					turn.seenToolStarts.add(callId);
					const toolName = String(update.name ?? update.title ?? "tool");
					const args = update.args ?? update.rawInput ?? {};
					sink.onToolStart(callId, toolName, args);
				}
				// 缓存并实时推送中间输出（如命令流式日志、转后台任务时的 taskId 与头部日志）
				const partial = extractAcpToolOutput(update);
				if (partial) {
					const prevPartial = turn.pendingToolOutputs.get(callId) ?? "";
					if (partial !== prevPartial) {
						turn.pendingToolOutputs.set(callId, partial);
						const delta = prevPartial && partial.startsWith(prevPartial) ? partial.slice(prevPartial.length) : partial;
						if (delta) {
							sink.onToolUpdate?.(callId, delta);
							// 工具转后台或产生中间输出后可能紧跟 PreInvocation，标记待检 Hook
							clearAgyHookRetryTimers(turn);
							turn.pendingHookCheck = true;
						}
					}
				}
				return;
			}
			if (!turn.seenToolStarts.has(callId)) {
				flushDeferredSteersAfterText();
				turn.inTextBlock = false;
				turn.seenToolStarts.add(callId);
				const toolName = String(update.name ?? update.title ?? "tool");
				const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;
				if (!turn.toolCallMeta) turn.toolCallMeta = new Map();
				turn.toolCallMeta.set(callId, { name: toolName, args });
				sink.onToolStart(callId, toolName, args);
			}
			if (!turn.seenToolEnds.has(callId)) {
				turn.seenToolEnds.add(callId);
				let content = extractAcpToolOutput(update) || turn.pendingToolOutputs.get(callId) || "";
				let elicitError = false;
				const cachedElicit = this.completedElicitationOutputs.get(callId);
				if (cachedElicit) {
					this.completedElicitationOutputs.delete(callId);
					if (!content) {
						content = cachedElicit.output;
						elicitError = cachedElicit.isError;
					}
				}
				const cachedMeta = turn.toolCallMeta?.get(callId);
				const toolName = String(
					update.name ?? cachedMeta?.name ?? update.title ?? (update.kind === "read" ? "read_file" : ""),
				);
				const rawUpdateArgs =
					(update.args ?? update.rawInput) && typeof (update.args ?? update.rawInput) === "object"
						? ((update.args ?? update.rawInput) as Record<string, unknown>)
						: {};
				const toolArgs = Object.keys(rawUpdateArgs).length > 0 ? rawUpdateArgs : (cachedMeta?.args ?? {});
				if (!content && status === "completed" && turn.sessionId) {
					const backfill = findLatestToolOutput(turn.sessionId, toolName, toolArgs, { requireAllSettled: true });
					content = backfill.output;
					if (!backfill.found) {
						const scheduleBackfill = (delayMs: number, attempt: number) => {
							const timer = setTimeout(() => {
								if (turn.aborted) return;
								const res = findLatestToolOutput(turn.sessionId, toolName, toolArgs, { requireAllSettled: true });
								if (res.output) {
									sink.onToolEnd(callId, { output: res.output });
								} else if (!res.found && attempt < 3) {
									scheduleBackfill(attempt === 1 ? 400 : 1000, attempt + 1);
								}
							}, delayMs);
							timer.unref?.();
						};
						scheduleBackfill(150, 1);
					}
				}
				const rawObj =
					update.rawOutput && typeof update.rawOutput === "object"
						? (update.rawOutput as AcpToolOutputObject)
						: undefined;
				const isError =
					elicitError || status === "failed" || (typeof rawObj?.exit_code === "number" && rawObj.exit_code !== 0);
				sink.onToolEnd(callId, isError ? { error: content } : { output: content });
				// 工具结束后标记待检 Hook（如 PreInvocation），在下一次思考/正文/工具调用前扫描并按需异步补扫
				clearAgyHookRetryTimers(turn);
				turn.pendingHookCheck = true;
			}
			return;
		}

		if (kind === "usage_update") {
			let updated = false;
			if (typeof update.used === "number" && update.used > 0) {
				turn.contextTokens = update.used;
				this.lastContextTokens = update.used;
				updated = true;
			}
			if (typeof update.size === "number" && update.size > 0) {
				turn.contextWindow = update.size;
				this.lastContextWindow = update.size;
				updated = true;
			}
			if (updated) {
				sink.onContextUsageUpdate?.({
					contextTokens: (turn.contextTokens ?? 0) > 0 ? turn.contextTokens : undefined,
					contextWindow: (turn.contextWindow ?? 0) > 0 ? turn.contextWindow : undefined,
				});
			}
		}
	}

	/**
	 * 确保当前 ACP 进程已经加载或创建好对应的 session，并应用模型与思考深度配置
	 */
	async prepareSession(
		proc: ChildProcess,
		sink: AgentEventSink,
		allowModelRefreshRetry = true,
	): Promise<{ sid: string; proc: ChildProcess }> {
		let activeProc = proc;
		let sid = this.activeSessionId;
		let entry = sid ? this.loadedSessions.get(sid) : undefined;

		if (!sid || !entry || entry.cwd !== this.cwd) {
			const sessionMeta = this.buildSystemPromptMeta();
			if (sid) {
				const resumePayload: Record<string, unknown> = {
					sessionId: sid,
					cwd: this.cwd,
					mcpServers: this.getMcpServers(),
				};
				if (sessionMeta) {
					resumePayload._meta = sessionMeta;
				}
				try {
					await this.sendRpc(activeProc, "session/resume", resumePayload);
				} catch (firstErr) {
					// 禁止静默降级为 session/new（会覆盖原会话并彻底丢失上下文与缓存）；仅尝试重试一次
					agyAcpLog.warn("agy_acp.session.resume_failed_retrying", {
						sid,
						error: firstErr instanceof Error ? firstErr.message : String(firstErr),
					});
					try {
						const retryProc =
							activeProc.exitCode === null && !activeProc.killed ? activeProc : await this.ensureAcpReady();
						await this.sendRpc(retryProc, "session/resume", resumePayload);
						activeProc = retryProc;
						agyAcpLog.info("agy_acp.session.resume_recovered", { sid });
					} catch (retryErr) {
						const reason = retryErr instanceof Error ? retryErr.message : String(firstErr);
						agyAcpLog.error("agy_acp.session.resume_failed", {
							sid,
							firstError: firstErr instanceof Error ? firstErr.message : String(firstErr),
							retryError: reason,
						});
						throw new Error(`恢复历史会话失败（${sid}）：${reason}`);
					}
				}
			} else {
				const newPayload: Record<string, unknown> = {
					cwd: this.cwd,
					mcpServers: this.getMcpServers(),
				};
				if (sessionMeta) {
					newPayload._meta = sessionMeta;
				}
				const created = await this.sendRpc<{ sessionId?: string }>(activeProc, "session/new", newPayload);
				sid = created?.sessionId ?? null;
				if (!sid) {
					throw new Error("ACP session/new 未返回 sessionId");
				}
				this.noteSessionId(sid, sink);
			}
			entry = { cwd: this.cwd, modelId: "", effort: "" };
			this.loadedSessions.set(sid, entry);
		}

		// 同步模型与推理深度：只剥本引擎的命名空间，网关目录的 "provider/model:level" 要原样给 agy
		const bareModel = stripAgyEnginePrefix(this.currentModel);
		if ((!bareModel || bareModel === "default") && entry.modelId) {
			// 已选过非默认模型后切回 default：重启常驻进程刷新会话以复位回引擎默认模型
			if (allowModelRefreshRetry && !this.hasActiveTurn()) {
				this.stopPersistentProcess();
				const refreshedProc = await this.ensureAcpReady("");
				return await this.prepareSession(refreshedProc, sink, false);
			}
		} else if (bareModel && bareModel !== "default" && bareModel !== entry.modelId) {
			try {
				await this.sendRpc(activeProc, "session/set_model", {
					sessionId: sid,
					modelId: bareModel,
				});
				entry.modelId = bareModel;
				// 切换具体后缀模型后，重设已应用思考深度缓存
				entry.effort = "";
			} catch (err) {
				// 网关目录模型（如 magpie）可能已在外部增删勾选，常驻 agy 进程仍缓存旧目录；
				// 无活跃轮次时重启一次常驻进程刷新目录后重试，禁止静默吞掉切模型失败（否则会沿用旧默认模型发请求）。
				if (allowModelRefreshRetry && !this.hasActiveTurn() && isMagpieGatewayModelId(bareModel)) {
					agyAcpLog.warn("agy_acp.model.set_failed_refreshing", {
						sid,
						model: bareModel,
						error: err instanceof Error ? err.message : String(err),
					});
					this.stopPersistentProcess();
					const refreshedProc = await this.ensureAcpReady(bareModel);
					return await this.prepareSession(refreshedProc, sink, false);
				}
				const reason = err instanceof Error ? err.message : String(err);
				agyAcpLog.warn("agy_acp.model.set_failed", { sid, model: bareModel, error: reason });
				throw new Error(`切换模型失败（${bareModel}）：${reason}`);
			}
		}

		// 档位已写在模型名里（"...:high" 或 "...-high"）时不再发 thought_level，
		// 否则 agy 会拿到两个档位
		const modelHasEffortSuffix = /[-:](low|medium|high|xhigh|max)$/i.test(bareModel);
		if (!modelHasEffortSuffix && ACP_EFFORT_LEVELS.has(this.currentThinkingLevel)) {
			const effort = this.currentThinkingLevel === "max" ? "xhigh" : this.currentThinkingLevel;
			if (effort !== entry.effort) {
				try {
					await this.sendRpc(activeProc, "session/set_config_option", {
						sessionId: sid,
						configId: "thought_level",
						value: effort,
					});
					entry.effort = effort;
				} catch (err) {
					agyAcpLog.warn("agy_acp.effort.set_failed", {
						sid,
						effort,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}

		await this.applyEnginePermissionMode(activeProc, sid, true);

		return { sid, proc: activeProc };
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.compactingPromise) {
			await this.compactingPromise.catch(() => {});
		}
		const mySeq = ++this.turnSeq;
		const turnModel = this.currentModel;
		this.clearIdleTimer();

		const promptBlocks = this.buildPromptBlocks(prompt, attachments);
		let proc: ChildProcess;
		let sid: string;
		this.pendingPromptPrepares++;
		try {
			try {
				proc = await this.ensureAcpReady();
				if (mySeq !== this.turnSeq) return;
			} catch (err) {
				if (mySeq !== this.turnSeq) return;
				const msg = err instanceof Error ? err.message : String(err);
				sink.onError(`无法启动 Antigravity ACP: ${msg}。请确保已安装 agy 并完成登录。`);
				return;
			}
			try {
				({ sid, proc } = await this.prepareSession(proc, sink));
				if (mySeq !== this.turnSeq) return;
			} catch (err) {
				if (mySeq !== this.turnSeq) return;
				const msg = err instanceof Error ? err.message : String(err);
				// 模型切换失败（如未知模型 ID）直接透出，不再误报成未安装/未登录
				sink.onError(msg.startsWith("切换模型失败") ? msg : `Antigravity ACP 会话初始化失败: ${msg}`);
				return;
			}
		} finally {
			this.pendingPromptPrepares = Math.max(0, this.pendingPromptPrepares - 1);
		}

		return new Promise<void>((resolve) => {
			const transcriptPath = sid ? getAgyTranscriptPath(sid) : undefined;
			let initialTranscriptOffset = 0;
			if (transcriptPath) {
				try {
					initialTranscriptOffset = statSync(transcriptPath).size;
				} catch {
					initialTranscriptOffset = 0;
				}
			}
			const turn: AcpActiveTurn = {
				seq: mySeq,
				sessionId: sid,
				model: turnModel,
				sink,
				aborted: false,
				completed: false,
				hadText: false,
				inTextBlock: false,
				contextTokens: 0,
				contextWindow: 0,
				seenToolStarts: new Set(),
				seenToolEnds: new Set(),
				pendingToolOutputs: new Map(),
				transcriptPath,
				transcriptOffset: initialTranscriptOffset,
				pendingHookCheck: Boolean(transcriptPath),
				seenHookSteps: new Set(),
				resolve: () => {
					clearAgyHookRetryTimers(turn);
					if (this.activeTurns.get(sid) === turn) {
						this.activeTurns.delete(sid);
					}
					if (mySeq === this.turnSeq && this.mainTurnSessionId === sid) {
						this.mainTurnSessionId = null;
					}
					if (this.activeTurns.size === 0 && this.activeProcess && this.activeProcess.exitCode === null) {
						this.scheduleIdleTimer();
					}
					maybeCleanupAfterAgyTurn(this);
					this.maybeCleanupAfterPermissionChange();
					resolve();
				},
			};
			this.activeTurns.set(sid, turn);
			this.mainTurnSessionId = sid;

			// session/prompt 可能运行较长时间（含多步工具调用），不设短 RPC 超时（timeoutMs = 0）
			const promptRpcId = this.nextRpcId;
			turn.promptRpcId = promptRpcId;
			console.info(`[agy-acp] prompt start sid=${sid} rpcId=${promptRpcId} pid=${proc.pid ?? "?"}`);
			const promptPromise = this.sendRpc<AcpPromptResponse>(
				proc,
				"session/prompt",
				{
					sessionId: sid,
					prompt: promptBlocks,
				},
				0,
			);
			this.bindPromptRpc(turn, promptRpcId, promptPromise);
		});
	}

	/**
	 * 绑定一次 session/prompt RPC 的完成与异常处理：
	 * - 若该 RPC 已被更新的并发 steer session/prompt 接管（turn.promptRpcId !== promptRpcId），仅累加用量并唤醒 steer 确认，不结束整个 turn；
	 * - 若该 RPC 是当前最新掌管 turn 的请求，则在结束时执行工具补全、Hook 尾扫与 onTurnComplete 收尾。
	 */
	private bindPromptRpc(
		turn: AcpActiveTurn,
		promptRpcId: number,
		rpcPromise: Promise<AcpPromptResponse>,
		isEarlyRejected?: () => boolean,
	): void {
		const sid = turn.sessionId;
		const mySeq = turn.seq;
		const sink = turn.sink;
		const startedAt = Date.now();
		rpcPromise
			.then((res) => {
				const elapsedMs = Date.now() - startedAt;
				if (turn.aborted || (mySeq !== undefined && mySeq !== this.turnSeq)) {
					console.info(
						`[agy-acp] prompt done(ignored) sid=${sid} rpcId=${promptRpcId} elapsedMs=${elapsedMs} aborted=${Boolean(turn.aborted)}`,
					);
					turn.resolve?.();
					return;
				}
				if (turn.promptRpcId !== promptRpcId) {
					console.info(
						`[agy-acp] prompt done(steered) sid=${sid} rpcId=${promptRpcId} activeRpcId=${turn.promptRpcId ?? "?"} elapsedMs=${elapsedMs}`,
					);
					// 被更新的 steer session/prompt 接管提前返回：累加前段用量并通知 steer 已受理，不结束当前 turn
					if (res?.usage) {
						const acc = (turn.accumulatedUsage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
						acc.inputTokens += res.usage.inputTokens ?? 0;
						acc.outputTokens += res.usage.outputTokens ?? 0;
						acc.cacheReadTokens += res.usage.cachedReadTokens ?? 0;
					}
					const cb = turn.steerAcceptCallbacks?.get(promptRpcId);
					if (cb) {
						turn.steerAcceptCallbacks?.delete(promptRpcId);
						cb();
					}
					return;
				}
				if (this.closingProcess) {
					// 关闭常驻子进程期间底层返回的 end_turn 属于被动收尾，不能当作正常完成写盘，否则停机采样会漏记中断会话
					console.info(
						`[agy-acp] prompt done(interrupted) sid=${sid} rpcId=${promptRpcId} elapsedMs=${elapsedMs} stopReason=${typeof res?.stopReason === "string" ? res.stopReason : "none"}`,
					);
					turn.aborted = true;
					sink?.onError("Antigravity ACP 进程已停止，本轮按中断处理");
					turn.resolve?.();
					return;
				}
				// 并发 steer 乱序完成时，先排空尚未触发的 steerAcceptCallbacks 与 deferredSteers，确保已受理的用户气泡在 turn.completed 置位前全部落位
				if (turn.steerAcceptCallbacks && turn.steerAcceptCallbacks.size > 0) {
					const pendingCbs = [...turn.steerAcceptCallbacks.values()];
					turn.steerAcceptCallbacks.clear();
					for (const cb of pendingCbs) {
						cb();
					}
				}
				if (turn.deferredSteers && turn.deferredSteers.length > 0) {
					flushDeferredSteers(turn);
				} else {
					clearSteerTailTimer(turn);
				}
				turn.completed = true;
				// 若底层 ACP 在轮次结束时仍未发出某个工具的 completed/failed 更新，补发结束事件并尽量携带中间或后台提示输出
				for (const callId of turn.seenToolStarts) {
					if (!turn.seenToolEnds.has(callId)) {
						turn.seenToolEnds.add(callId);
						let fallbackOut = turn.pendingToolOutputs.get(callId) || "";
						if (!fallbackOut && sid) {
							const meta = turn.toolCallMeta?.get(callId);
							if (meta?.name) {
								fallbackOut = findLatestToolOutput(sid, meta.name, meta.args, { requireAllSettled: true }).output;
							}
							if (!fallbackOut) {
								fallbackOut = findLatestUnclosedGenericOutput(sid);
							}
						}
						sink?.onToolEnd(callId, { output: fallbackOut });
					}
				}
				// 回合收尾前再做一次轻量尾扫，覆盖 PostInvocation / Stop 等末尾 Hook
				if (turn.transcriptPath) {
					turn.pendingHookCheck = true;
					flushPendingAgyHookEvents(turn);
				}
				const usage = res?.usage;
				const acc = turn.accumulatedUsage;
				const hasUsage = Boolean(usage || acc);
				const inputTokens = (acc?.inputTokens ?? 0) + (usage?.inputTokens ?? 0);
				const outputTokens = (acc?.outputTokens ?? 0) + (usage?.outputTokens ?? 0);
				const cacheReadTokens = (acc?.cacheReadTokens ?? 0) + (usage?.cachedReadTokens ?? 0);
				const fallbackCtx =
					usage?.totalTokens ??
					(usage ? (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0) + (usage.outputTokens ?? 0) : 0);
				const contextTokens =
					(turn.contextTokens ?? 0) > 0 ? turn.contextTokens : fallbackCtx > 0 ? fallbackCtx : undefined;
				const turnMeta: AgentTurnMeta & { sessionId?: string } = {
					usage: hasUsage ? { inputTokens, outputTokens, cacheReadTokens } : undefined,
					contextTokens,
					contextWindow: (turn.contextWindow ?? 0) > 0 ? turn.contextWindow : undefined,
					model: turn.model,
					sessionId: sid,
					stopReason: typeof res?.stopReason === "string" && res.stopReason ? res.stopReason : undefined,
				};
				console.info(
					`[agy-acp] prompt done sid=${sid} rpcId=${promptRpcId} elapsedMs=${elapsedMs} stopReason=${turnMeta.stopReason ?? "none"}`,
				);
				sink?.onTurnComplete(turnMeta);
				turn.resolve?.();
			})
			.catch((err) => {
				const elapsedMs = Date.now() - startedAt;
				const errMsg = err instanceof Error ? err.message : String(err);
				console.warn(
					`[agy-acp] prompt error sid=${sid} rpcId=${promptRpcId} elapsedMs=${elapsedMs} aborted=${Boolean(turn.aborted)}: ${errMsg}`,
				);
				agyAcpLog.warn("agy_acp.prompt.failed", {
					sid,
					rpcId: promptRpcId,
					elapsedMs,
					aborted: Boolean(turn.aborted),
					error: errMsg,
				});
				if (isEarlyRejected?.()) {
					return;
				}
				if (turn.aborted || (mySeq !== undefined && mySeq !== this.turnSeq)) {
					turn.resolve?.();
					return;
				}
				if (turn.promptRpcId !== promptRpcId) {
					return;
				}
				const msg = err instanceof Error ? err.message : String(err);
				sink?.onError(`Antigravity ACP 执行失败: ${msg}`);
				turn.resolve?.();
			});
	}

	/**
	 * 从本地 transcript.jsonl 末尾读取最新一条 CHECKPOINT 记录，供官方 ACP /compact 提取完整压缩摘要
	 */
	private readLatestAgyCheckpoint(sessionId: string): { stepIndex: number; content: string } {
		const transcriptPath = getAgyTranscriptPath(sessionId);
		if (!transcriptPath || !existsSync(transcriptPath)) {
			return { stepIndex: -1, content: "" };
		}
		try {
			const lines = readFileSync(transcriptPath, "utf8").split(/\r?\n/);
			for (let i = lines.length - 1; i >= 0; i--) {
				const line = lines[i].trim();
				if (!line.startsWith("{")) continue;
				try {
					const obj = JSON.parse(line) as { type?: string; step_index?: number; content?: string };
					if (obj.type === "CHECKPOINT" && typeof obj.content === "string" && obj.content.trim()) {
						return {
							stepIndex: typeof obj.step_index === "number" ? obj.step_index : i,
							content: obj.content.trim(),
						};
					}
				} catch (error) {
					agyAcpLog.debug("agy_acp.checkpoint.line_parse_skipped", {
						sid: sessionId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		} catch (error) {
			agyAcpLog.warn("agy_acp.checkpoint.read_failed", {
				sid: sessionId,
				file: transcriptPath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return { stepIndex: -1, content: "" };
	}

	/**
	 * 通过官方 ACP session/prompt 原位发送 `/compact` 压缩当前会话上下文，无需杀进程或拉起独立 PTY 子进程
	 */
	async compactSession(instructions?: string): Promise<AgyCompactResult> {
		if (this.compactingPromise) {
			return this.compactingPromise;
		}
		const run = async (): Promise<AgyCompactResult> => {
			const sessionId = this.activeSessionId;
			if (!sessionId) {
				return { ok: false, error: "当前是空白新对话，无需压缩" };
			}
			if (this.activeTurns.has(sessionId)) {
				return { ok: false, error: "当前会话正在生成中，请等待完成或停止后再压缩" };
			}

			const preCheckpoint = this.readLatestAgyCheckpoint(sessionId);
			let tokensBefore = this.lastContextTokens > 0 ? this.lastContextTokens : undefined;
			let firstObservedUsed: number | undefined;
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
				onError: (msg) => {
					if (!compactError) compactError = typeof msg === "string" ? msg : msg.message;
				},
				onContextUsageUpdate: (info) => {
					if (typeof info.contextTokens === "number" && info.contextTokens > 0 && firstObservedUsed === undefined) {
						firstObservedUsed = info.contextTokens;
					}
				},
			};

			let proc: ChildProcess;
			let sid: string;
			try {
				proc = await this.ensureAcpReady();
				({ sid, proc } = await this.prepareSession(proc, compactSink));
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				agyAcpLog.warn("agy_acp.compact.prepare_failed", { sid: sessionId, error: msg });
				return { ok: false, error: `启动或恢复 Antigravity ACP 失败: ${msg}` };
			}

			const compactTurn: AcpActiveTurn = {
				sessionId: sid,
				sink: compactSink,
				aborted: false,
				completed: false,
				hadText: false,
				inTextBlock: false,
				contextTokens: 0,
				contextWindow: this.lastContextWindow,
				seenToolStarts: new Set(),
				seenToolEnds: new Set(),
				pendingToolOutputs: new Map(),
				toolCallMeta: new Map(),
			};

			const cmdText = instructions?.trim() ? `/compact ${instructions.trim()}` : "/compact";
			this.activeTurns.set(sid, compactTurn);
			this.clearIdleTimer();
			try {
				const res = await this.sendRpc<AcpPromptResponse>(
					proc,
					"session/prompt",
					{
						sessionId: sid,
						prompt: [{ type: "text", text: cmdText }],
					},
					180_000,
				);
				compactTurn.completed = true;
				const postCheckpoint = this.readLatestAgyCheckpoint(sid);
				const hasNewCheckpoint = postCheckpoint.stepIndex > preCheckpoint.stepIndex && Boolean(postCheckpoint.content);
				const trimmedReply = replyText.trim();
				if (compactError && !hasNewCheckpoint && !trimmedReply) {
					return { ok: false, error: compactError };
				}
				if (!hasNewCheckpoint && !trimmedReply) {
					return { ok: false, error: "ACP /compact 未生成新的压缩摘要" };
				}
				if (tokensBefore === undefined && firstObservedUsed !== undefined) {
					tokensBefore = firstObservedUsed;
				}
				const usage = res?.usage;
				const fallbackAfter =
					usage?.totalTokens ??
					(usage ? (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0) + (usage.outputTokens ?? 0) : 0);
				const tokensAfter =
					(compactTurn.contextTokens ?? 0) > 0
						? compactTurn.contextTokens
						: fallbackAfter > 0
							? fallbackAfter
							: undefined;
				if (typeof tokensAfter === "number" && tokensAfter > 0) {
					this.lastContextTokens = tokensAfter;
				}
				const firstLine =
					trimmedReply
						.split(/\r?\n/)
						.find((l) => l.trim())
						?.trim() ?? "";
				return {
					ok: true,
					summary: firstLine,
					checkpointSummary: hasNewCheckpoint ? postCheckpoint.content : undefined,
					tokensBefore,
					tokensAfter,
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				agyAcpLog.warn("agy_acp.compact.failed", { sid, error: msg });
				return { ok: false, error: `ACP /compact 执行失败: ${msg}` };
			} finally {
				if (this.activeTurns.get(sid) === compactTurn) {
					this.activeTurns.delete(sid);
				}
				this.scheduleIdleTimer();
			}
		};
		this.compactingPromise = run().finally(() => {
			this.compactingPromise = null;
		});
		return this.compactingPromise;
	}

	async abort(): Promise<void> {
		this.turnSeq++;
		this.clearIdleTimer();
		const sid = this.mainTurnSessionId;
		const turn = sid ? this.activeTurns.get(sid) : undefined;
		const proc = this.activeProcess;
		if (turn && sid) {
			turn.aborted = true;
			if (proc && turn.sessionId) {
				this.sendNotification(proc, "session/cancel", { sessionId: turn.sessionId });
			}
			this.activeTurns.delete(sid);
			this.mainTurnSessionId = null;
			turn.resolve?.();
			// 给 ACP Server 短暂优雅取消时间；若 2s 内被取消的 prompt RPC 仍挂起，强制重建进程
			if (proc && turn.promptRpcId !== undefined) {
				const cancelledRpcId = turn.promptRpcId;
				const killFallback = setTimeout(() => {
					if (this.activeProcess === proc && this.pendingRpcs.has(cancelledRpcId)) {
						this.stopPersistentProcess();
					}
				}, 2000);
				killFallback.unref?.();
			}
			return;
		}
		// 尚处于 initialize / session/new / session/load 准备阶段（尚未注册主回合），
		// 若无其他活跃回合，直接停止挂起的常驻进程，避免准备完成后继续执行或卡死。
		if (proc && this.activeTurns.size === 0 && (this.pendingRpcs.size > 0 || this.initPromise !== null)) {
			this.stopPersistentProcess();
		}
	}

	/**
	 * 复用当前常驻 ACP 进程执行一次临时独立问答（用于随手问，不新拉进程、不污染主会话）
	 */
	async runEphemeralPrompt({
		messages,
		model,
		thinkingLevel,
		systemPrompt,
		signal,
		onDelta,
	}: AgyAcpEphemeralPromptParams): Promise<{ text: string; model: string }> {
		signal?.throwIfAborted?.();
		this.clearIdleTimer();

		const qaCwd = ensureAgyQuickAskDir();

		// 随手问传入的模型可能带引擎前缀，也可能是网关目录的 "provider/model:level"
		const askedModel = stripAgyEnginePrefix(model);
		const resolvedModel = askedModel && askedModel !== "default" ? askedModel : stripAgyEnginePrefix(this.currentModel);

		let proc = await this.ensureAcpReady(resolvedModel);
		signal?.throwIfAborted?.();

		const ephemeralMeta = this.buildSystemPromptMeta(systemPrompt);
		const ephemeralNewPayload: Record<string, unknown> = {
			cwd: qaCwd,
			mcpServers: [],
		};
		if (ephemeralMeta) {
			ephemeralNewPayload._meta = ephemeralMeta;
		}
		const created = await this.sendRpc<{ sessionId?: string }>(proc, "session/new", ephemeralNewPayload);
		let sid = created?.sessionId;
		if (!sid) {
			throw new Error("ACP 随手问创建临时会话失败");
		}

		let onAbort: (() => void) | undefined;
		let abortHardTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			if (resolvedModel && resolvedModel !== "default") {
				try {
					await this.sendRpc(proc, "session/set_model", {
						sessionId: sid,
						modelId: resolvedModel,
					});
				} catch (err) {
					if (!this.hasActiveTurn() && isMagpieGatewayModelId(resolvedModel)) {
						this.stopPersistentProcess();
						proc = await this.ensureAcpReady(resolvedModel);
						signal?.throwIfAborted?.();
						const retryCreated = await this.sendRpc<{ sessionId?: string }>(proc, "session/new", ephemeralNewPayload);
						sid = retryCreated?.sessionId;
						if (!sid) {
							throw new Error("ACP 随手问创建临时会话失败");
						}
						try {
							await this.sendRpc(proc, "session/set_model", {
								sessionId: sid,
								modelId: resolvedModel,
							});
						} catch (retryErr) {
							const reason = retryErr instanceof Error ? retryErr.message : String(retryErr);
							throw new Error(`切换模型失败（${resolvedModel}）：${reason}`);
						}
					} else {
						const reason = err instanceof Error ? err.message : String(err);
						throw new Error(`切换模型失败（${resolvedModel}）：${reason}`);
					}
				}
			}

			const modelHasEffortSuffix = /[-:](low|medium|high|xhigh|max)$/i.test(resolvedModel || "");
			if (!modelHasEffortSuffix && thinkingLevel && thinkingLevel !== "off") {
				const mapped = thinkingLevel === "minimal" ? "low" : thinkingLevel === "max" ? "xhigh" : thinkingLevel;
				if (ACP_EFFORT_LEVELS.has(mapped)) {
					await this.sendRpc(proc, "session/set_config_option", {
						sessionId: sid,
						configId: "thought_level",
						value: mapped,
					}).catch((err) => {
						agyAcpLog.debug("agy_acp.ephemeral.effort_set_failed", {
							sid,
							effort: mapped,
							error: err instanceof Error ? err.message : String(err),
						});
					});
				}
			}

			// 构造单次 prompt 内容块（systemPrompt 已通过官方 _meta.antigravity.systemPrompt.append 注入，这里仅拼历史和附件/图片）
			const promptBlocks: AcpContentBlock[] = [];
			const textParts: string[] = [];
			if (messages.length > 1) {
				const historyLines: string[] = [];
				for (const m of messages.slice(0, -1)) {
					const roleLabel = m.role === "user" ? "User" : "Assistant";
					const attTexts = (m.attachments ?? []).map((a) => quickAskAttachmentText(a)).join("\n");
					historyLines.push(`${roleLabel}: ${m.content}${attTexts ? `\n${attTexts}` : ""}`);
				}
				textParts.push(`[Previous Quick Ask Turns]\n${historyLines.join("\n\n")}`);
			}
			const latest = messages.at(-1);
			const latestAttText = (latest?.attachments ?? []).map((a) => quickAskAttachmentText(a)).join("\n");
			textParts.push(`${latest?.content ?? ""}${latestAttText ? `\n\n${latestAttText}` : ""}`);
			promptBlocks.push({ type: "text", text: textParts.join("\n\n") });

			for (const m of messages) {
				for (const att of m.attachments ?? []) {
					if (att?.image?.data && att?.image?.mimeType) {
						promptBlocks.push({
							type: "image",
							data: att.image.data,
							mimeType: att.image.mimeType,
						});
					}
				}
			}

			let collectedText = "";
			const errState: { error: Error | null } = { error: null };
			const turn: AcpActiveTurn = {
				sessionId: sid,
				aborted: false,
				completed: false,
				hadText: false,
				seenToolStarts: new Set(),
				seenToolEnds: new Set(),
				pendingToolOutputs: new Map(),
				sink: {
					onThinkingDelta: () => {},
					onTextDelta: (delta) => {
						collectedText += delta;
						onDelta?.(delta);
					},
					onToolStart: () => {},
					onToolEnd: () => {},
					onTurnComplete: () => {},
					onError: (err) => {
						errState.error = new Error(typeof err === "string" ? err : err?.message || "ACP error");
					},
				},
			};
			this.activeTurns.set(sid, turn);

			const abortRacePromise = new Promise<never>((_resolve, reject) => {
				onAbort = () => {
					turn.aborted = true;
					this.sendNotification(proc, "session/cancel", { sessionId: sid });
					abortHardTimer = setTimeout(() => {
						reject(new Error("ACP 随手问已取消（等待引擎中止超时）"));
					}, 3000);
					abortHardTimer.unref?.();
				};
				if (signal?.aborted) {
					onAbort();
				} else {
					signal?.addEventListener?.("abort", onAbort, { once: true });
				}
			});
			// 防止 abortRacePromise 在主 RPC 先结束时产生未处理拒绝
			abortRacePromise.catch(() => {});

			await Promise.race([
				this.sendRpc(
					proc,
					"session/prompt",
					{
						sessionId: sid,
						prompt: promptBlocks,
					},
					0,
				),
				abortRacePromise,
			]);
			signal?.throwIfAborted?.();
			if (errState.error) {
				throw errState.error;
			}
			const finalText = collectedText.trim();
			if (!finalText) {
				throw new Error("Model returned no answer");
			}
			return {
				text: finalText,
				model: resolvedModel && resolvedModel !== "default" ? `agy-acp/${resolvedModel}` : "agy-acp/default",
			};
		} finally {
			if (abortHardTimer) clearTimeout(abortHardTimer);
			if (onAbort) signal?.removeEventListener?.("abort", onAbort);
			if (sid) {
				this.activeTurns.delete(sid);
				void this.sendRpc(proc, "session/close", { sessionId: sid }, 5000).catch((err) => {
					agyAcpLog.debug("agy_acp.ephemeral.close_failed", {
						sid,
						error: err instanceof Error ? err.message : String(err),
					});
				});
			}
			if (this.activeTurns.size === 0 && this.activeProcess && this.activeProcess.exitCode === null) {
				this.scheduleIdleTimer();
			}
			maybeCleanupAfterAgyTurn(this);
			this.maybeCleanupAfterPermissionChange();
		}
	}
}
