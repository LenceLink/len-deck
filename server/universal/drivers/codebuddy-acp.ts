import type { ChildProcess } from "node:child_process";
import { killPidTree } from "../../process-utils.js";
import { spawnChild } from "../../spawn-child.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { resolveEngineCliLaunch } from "../../engine-cli.js";
import type { PromptAttachment, QuestionAnswer, UiQuestion, UiQuestionOption } from "../../protocol.js";
import { BaseAgentDriver, type AgentCapabilities, type AgentEventSink } from "../driver-base.js";
import { collectEnabledMcpServers, toAcpMcpServers } from "../engine-mcp.js";
import { decodeInlineImage, describeCliAttachment } from "../../domains/attachments.js";
import { probeEngineCliVersion } from "../../engine-cli.js";

/**
 * CodeBuddy Code ACP 驱动（通过常驻 `codebuddy --acp` stdio JSON-RPC 2.0 通信）。
 *
 * 本驱动与 agy-acp 相互独立：仅复用 ACP 标准协议骨架（initialize / session/new / session/prompt /
 * session/update / session/cancel / session/request_permission / elicitation/create），
 * 不引入任何 agy 专有逻辑（Hook/transcript 扫描、billion-context-proxy、quick-ask 目录、专属命令映射）。
 *
 * 协议字段以本机 codebuddy --acp 实测为准：
 * - initialize 结果含 protocolVersion / agentCapabilities / authMethods，无 agentInfo（不伪造）。
 * - session/new 结果含 models.availableModels / modes.availableModes / configOptions / multitaskOn。
 * - 流式事件：agent_message_chunk / agent_thought_chunk（content.text）。
 * - 工具卡片：tool_call / tool_call_update，工具名在 _meta["codebuddy.ai/toolName"] 或 title，
 *   工具参数在 input / rawInput，工具输出在 content[].content.text（非 rawOutput）。
 * - 上下文占用：usage_update 的 used / size；缓存读取在
 *   _meta["codebuddy.ai/usage"].prompt_tokens_details.cached_tokens，缺失时留空不伪造。
 * - session/prompt 结果无 usage 字段，因此 token 统计仅来自 usage_update。
 */

import {
	getEngineIdleTimeoutMs,
	touchPersistentEngine,
	unregisterPersistentEngine,
} from "../../domains/engine-idle-timeout.js";

const RPC_TIMEOUT_MS = 30 * 1000;
const PROMPT_STARTUP_CHECK_MS = 20 * 1000;
const PROMPT_ACTIVITY_CHECK_MS = 1000;
const PROMPT_RECONCILE_IDLE_MS = 5 * 1000;
const PROMPT_RECONCILE_INTERVAL_MS = 5 * 1000;
const PROMPT_ACTIVITY_TIMEOUT_MS = 90 * 1000;
const HISTORY_PARSE_CACHE_MAX = 64;

// 支持传给 ACP thought_level 的推理深度集合（max 映射为 xhigh，off 不下发）
const ACP_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * CodeBuddy ACP `session/new` 实测返回的 modes.availableModes（7 个，顺序固定）。
 * 通过 ACP 标准方法 `session/set_mode` 切换（实测返回 {} 成功），无需重启子进程。
 * 注意：默认 default 下每个工具仍会被 driver 自动放行，选 auto 才能让 cb 内置 AI 审查器介入。
 */
const CODEBUDDY_PERMISSION_MODES = [
	"default",
	"acceptEdits",
	"plan",
	"auto",
	"dontAsk",
	"bypassPermissions",
	"fullAccess",
] as const;

/**
 * 仅驱动层认识的虚拟模式：不下发给引擎（引擎侧仍用 default），
 * 由驱动在收到 request_permission 时直接自动勾选「允许」，恢复原先免打扰的行为。
 */
const AUTOPICK_MODE = "autoPick";

/** 进程级记住 UI 选择的模式（与 claude-code 驱动一致：单全局设置）。 */
let codebuddyPermissionMode: string = "autoPick";

/** 把 UI 模式翻译成引擎真实模式：autoPick 走 default 以触发权限请求，再由驱动自动勾选。 */
function engineModeFor(uiMode: string): string {
	return uiMode === AUTOPICK_MODE ? "default" : uiMode;
}

interface PendingRpcEntry {
	resolve: (result: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout> | null;
}

interface AcpPermissionOption {
	kind?: string;
	optionId?: string;
}

interface AcpContentBlock {
	type: "text" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

interface AcpToolContentItem {
	type?: string;
	content?: { type?: string; text?: string };
	text?: string;
}

interface AcpSessionUpdate {
	sessionUpdate?: string;
	content?: { text?: string } | AcpToolContentItem[];
	toolCallId?: string;
	name?: string;
	title?: string;
	kind?: string;
	status?: string;
	/** CodeBuddy 在 tool_call 的 input 中给出工具入参 */
	input?: Record<string, unknown>;
	rawInput?: Record<string, unknown>;
	args?: Record<string, unknown>;
	rawOutput?: unknown;
	used?: number;
	size?: number;
	_meta?: Record<string, unknown>;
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
		toolCall?: AcpSessionUpdate & { toolCallId?: string };
		update?: AcpSessionUpdate;
	};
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

interface PendingElicitation {
	proc: ChildProcess;
	rpcId: number | string;
	toolCallId?: string;
	schemaProps: Record<string, AcpElicitationProperty>;
	labelToConst: Map<string, Map<string, string>>;
}

/** AskUserQuestion 的 permission 请求：前端问卷答案回来后需回写 resolveInterruption 与放行响应。 */
interface PendingAskUserPermission {
	proc: ChildProcess;
	rpcId: number | string;
	sid: string;
	toolCallId: string;
	allowOptionId?: string;
	questions: UiQuestion[];
}

interface AcpPromptResponse {
	stopReason?: string;
	userMessageId?: string;
}

interface CodebuddyStepUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
}

interface AcpActiveTurn {
	seq: number;
	sessionId: string;
	sink: AgentEventSink | null;
	aborted: boolean;
	completed: boolean;
	inTextBlock: boolean;
	contextTokens: number;
	contextWindow: number;
	cachedReadTokens?: number;
	stepUsages?: Map<string, CodebuddyStepUsage>;
	stepLabels?: Map<string, string>;
	pendingStepTools?: string[];
	labeledToolCallIds?: Set<string>;
	promptRpcId?: number;
	seenToolStarts: Set<string>;
	seenToolEnds: Set<string>;
	pendingToolArgs?: Map<string, Record<string, unknown>>;
	pendingToolOutputs: Map<string, string>;
	pendingSynthesizedSteers?: string[];
	promptText: string;
	streamedText: string;
	startedAt: number;
	lastActivityAt: number;
	startupNotified: boolean;
	recoveryInFlight: boolean;
	activityTimer?: ReturnType<typeof setInterval>;
	resolve?: () => void;
}

interface CodebuddyAcpDriverOptions {
	executablePath?: string;
	extraArgs?: ReadonlyArray<string>;
	agentDir?: string;
	dataDir?: string;
}

/**
 * 解析 ACP 返回的模型 credits 倍率（如 "x0.29 credits" -> "0.29x"）。
 * 无匹配或空值返回 undefined（字段省略，UI 不渲染，不伪造 0.00x）。
 */
export function parseCredits(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const match = raw.match(/x\s*(\d+(?:\.\d+)?)/i);
	return match ? `${match[1]}x` : undefined;
}

function resolveUsageMetaObject(update: AcpSessionUpdate | undefined): Record<string, unknown> | undefined {
	const raw = update?._meta?.usage ?? update?._meta?.["codebuddy.ai/usage"];
	return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
}

/** 从 usage_update 的 _meta 中提取单步缓存读取 token（实测位于 _meta.usage，兼容 _meta["codebuddy.ai/usage"]）。 */
export function extractCodebuddyCachedReadTokens(update: AcpSessionUpdate | undefined): number | undefined {
	const meta = resolveUsageMetaObject(update);
	if (!meta) return undefined;
	const details = meta.prompt_tokens_details as Record<string, unknown> | undefined;
	const candidates = [
		details?.cached_tokens,
		meta.prompt_cache_hit_tokens,
		meta.cached_tokens,
		meta.cache_read_input_tokens,
	];
	for (const value of candidates) {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
	}
	return undefined;
}

/** 从 usage_update 的 _meta.usage 提取单步完整 token 用量（prompt_tokens 已含 cached_tokens，需扣减为未缓存输入）。 */
export function extractCodebuddyStepUsage(update: AcpSessionUpdate | undefined): CodebuddyStepUsage | undefined {
	const meta = resolveUsageMetaObject(update);
	if (!meta) return undefined;
	const promptTokens =
		typeof meta.prompt_tokens === "number" && Number.isFinite(meta.prompt_tokens) ? meta.prompt_tokens : undefined;
	const outputTokens =
		typeof meta.completion_tokens === "number" && Number.isFinite(meta.completion_tokens)
			? meta.completion_tokens
			: undefined;
	const cacheReadTokens = extractCodebuddyCachedReadTokens(update) ?? 0;
	if (promptTokens === undefined && outputTokens === undefined && cacheReadTokens === 0) return undefined;
	const missTokens =
		typeof meta.prompt_cache_miss_tokens === "number" && Number.isFinite(meta.prompt_cache_miss_tokens)
			? Math.max(0, meta.prompt_cache_miss_tokens)
			: promptTokens !== undefined
				? Math.max(0, promptTokens - cacheReadTokens)
				: 0;
	return {
		inputTokens: missTokens,
		outputTokens: Math.max(0, outputTokens ?? 0),
		cacheReadTokens,
	};
}

/** 从 CodeBuddy ACP tool_call_update 的 rawOutput / content 中提取可读的工具输出文本。 */
function extractCodebuddyToolOutput(update: AcpSessionUpdate | undefined): string {
	const extractFromRaw = (raw: unknown): string | undefined => {
		if (typeof raw === "string") return raw;
		if (Array.isArray(raw)) {
			const parts = raw.map((item) => extractFromRaw(item)).filter((v): v is string => Boolean(v && v.length > 0));
			return parts.length > 0 ? parts.join("\n") : undefined;
		}
		if (raw && typeof raw === "object") {
			const obj = raw as { output?: unknown; error?: unknown; text?: unknown; content?: unknown };
			if (typeof obj.output === "string") return obj.output;
			if (typeof obj.error === "string") return obj.error;
			if (typeof obj.text === "string") return obj.text;
			if (obj.content !== undefined) {
				const nested = extractFromRaw(obj.content);
				if (nested) return nested;
			}
		}
		return undefined;
	};

	if (update?.rawOutput !== undefined) {
		const extracted = extractFromRaw(update.rawOutput);
		if (extracted !== undefined) return extracted;
	}
	if (Array.isArray(update?.content)) {
		const parts: string[] = [];
		for (const item of update.content) {
			const text = item?.content?.text ?? item?.text;
			if (typeof text === "string" && text.length > 0) parts.push(text);
		}
		if (parts.length > 0) return parts.join("\n");
	}
	if (update?.rawOutput !== undefined) {
		try {
			return JSON.stringify(update.rawOutput);
		} catch {}
	}
	return "";
}

/** 探测 CodeBuddy CLI 是否安装（复用统一的 CLI 版本探测）。 */
export async function probeCodebuddyAcp(
	executablePath?: string,
): Promise<{ available: boolean; version?: string; error?: string }> {
	return probeEngineCliVersion("codebuddy-acp", executablePath);
}

export class CodebuddyAcpDriver extends BaseAgentDriver {
	readonly id = "codebuddy-acp";
	readonly name = "CodeBuddy (ACP)";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		supportsSubagents: false,
		// 原生支持 ACP session/steer（HandleSteer -> SteerInputBuffer），流式中可直接插队
		steerAsQueue: false,
	};

	private executablePath?: string;
	private extraArgs: ReadonlyArray<string>;
	private agentDir?: string;
	private dataDir?: string;
	private historyBaseDir = join(homedir(), ".codebuddy", "projects");
	private currentModel = "default";
	private currentThinkingLevel = "off";
	private activeSessionId: string | null = null;

	private activeProcess: ChildProcess | null = null;
	private activeSpawnCwd: string | null = null;
	private initPromise: Promise<unknown> | null = null;
	private nextRpcId = 1;
	private pendingRpcs = new Map<number | string, PendingRpcEntry>();
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private activeStderr = "";
	private loadedSessions = new Map<string, { cwd: string; modelId: string; effort: string; mode: string }>();
	/** 标记当前常驻子进程是否已经绑定/创建过 ACP 会话（含 listModels 触发的临时 session/new） */
	private processHasSession = false;

	private turnSeq = 0;
	private activeTurns = new Map<string, AcpActiveTurn>();
	private mainTurnSessionId: string | null = null;
	private lastContextWindow = 0;
	private pendingElicitations = new Map<string, PendingElicitation>();
	private elicitSeq = 0;
	/** AskUserQuestion 的 permission 请求，等待前端问卷答案后回写 resolveInterruption */
	private pendingAskUserPermissions = new Map<string, PendingAskUserPermission>();
	private askUserSeq = 0;
	/** 从 session/new 结果缓存的模型列表，避免 listModels 额外创建会话 */
	private cachedModels: Array<{ id: string; name: string; credits?: string }> = [];
	/** 挂起的 ACP 权限请求：转发到前端审批卡，答复后按 rpcId 回写引擎 */
	private pendingPermissions = new Map<
		string,
		{ rpcId: number | string; proc: ChildProcess; options: AcpPermissionOption[]; toolName: string }
	>();
	private permissionSeq = 0;

	constructor(cwd: string, options: CodebuddyAcpDriverOptions = {}) {
		super(cwd);
		this.executablePath = options.executablePath;
		this.extraArgs = options.extraArgs ?? [];
		this.agentDir = options.agentDir;
		this.dataDir = options.dataDir;
	}

	/** 构造 ACP session 所需的 MCP 服务列表（对齐 claude/codex/opencode）。 */
	private getMcpServers(cwd: string = this.cwd) {
		return toAcpMcpServers(
			collectEnabledMcpServers({
				cwd,
				agentDir: this.agentDir,
				dataDir: this.dataDir,
			}),
		);
	}

	override setCwd(cwd: string): void {
		if (this.cwd !== cwd) {
			super.setCwd(cwd);
			if (this.activeTurns.size === 0) this.stopPersistentProcess();
		}
	}

	async createSession(): Promise<string> {
		this.activeSessionId = null;
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		const nextId = sessionId || null;
		if (nextId !== this.activeSessionId) this.activeSessionId = nextId;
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
		if (sessionId) this.loadedSessions.delete(sessionId);
	}

	dispose(): void {
		this.clearIdleTimer();
		void this.abort();
		this.stopPersistentProcess();
	}

	override setThinkingLevel(level: string): void {
		this.currentThinkingLevel = level || "off";
	}

	override getSupportedThinkingLevels(_modelId?: string): string[] {
		return ["off", "low", "medium", "high", "xhigh", "max"];
	}

	override async setModel(modelId: string): Promise<void> {
		const next = modelId || "default";
		if (this.currentModel !== next) {
			this.currentModel = next;
			this.lastContextWindow = 0;
		}
	}

	/** UI 权限模式选择器（复用 Claude Permission Bar 的同一套接口与前端组件）。 */
	permissionModeOptions(): string[] {
		return [AUTOPICK_MODE, ...CODEBUDDY_PERMISSION_MODES];
	}

	/**
	 * 回写前端审批卡的答复（复用 pi 的 tool_approval_* 通道）。
	 * requestId 形如 `cbperm:<n>`，按选项 kind 匹配 allow_once/allow_always 或 reject/deny。
	 */
	async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		_editedParams?: Record<string, unknown>,
		_reason?: string,
	): Promise<boolean> {
		const entry = this.pendingPermissions.get(requestId);
		if (!entry) return false;
		this.pendingPermissions.delete(requestId);
		if (!entry.proc.stdin?.writable) return false;
		const kindOf = (o: AcpPermissionOption) => String(o.kind || o.optionId || "");
		let picked: AcpPermissionOption | undefined;
		if (decision === "deny") {
			picked =
				entry.options.find((o) => /^reject_once$/i.test(kindOf(o))) ??
				entry.options.find((o) => /reject|deny/i.test(kindOf(o)));
		} else {
			picked =
				entry.options.find((o) => /^allow_once$/i.test(kindOf(o))) ??
				entry.options.find(
					(o) => !/reject|deny|allow_always/i.test(kindOf(o)) && /(?:^|_)allow(?:_|$)/i.test(kindOf(o)),
				);
		}
		// 引擎没给拒绝项时用 cancelled 语义终止，同样不会让引擎挂住。
		const result = picked?.optionId
			? { outcome: { outcome: "selected", optionId: picked.optionId } }
			: { outcome: { outcome: decision === "deny" ? "cancelled" : "selected" } };
		try {
			entry.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: entry.rpcId, result }) + "\n");
			return true;
		} catch {
			return false;
		}
	}

	currentPermissionMode(): string {
		return codebuddyPermissionMode;
	}

	setPermissionMode(mode: string): void {
		if (mode !== AUTOPICK_MODE && !(CODEBUDDY_PERMISSION_MODES as readonly string[]).includes(mode)) return;
		codebuddyPermissionMode = mode;
		const proc = this.activeProcess;
		const sid = this.activeSessionId;
		if (proc && proc.exitCode === null && !proc.killed && sid) {
			void this.applyEnginePermissionMode(proc, sid);
		}
	}

	/** 若目标引擎模式与会话缓存不一致，下发 session/set_mode 并同步缓存。 */
	private async applyEnginePermissionMode(proc: ChildProcess, sid: string): Promise<void> {
		const engineMode = engineModeFor(codebuddyPermissionMode);
		if (!engineMode) return;
		const entry = this.loadedSessions.get(sid);
		if (entry && entry.mode === engineMode) return;
		try {
			await this.sendRpc(proc, "session/set_mode", {
				sessionId: sid,
				modeId: engineMode,
			});
			// 仅当权限模式在 RPC 期间未再次变更时更新缓存，防止乱序覆盖最新选择
			if (engineModeFor(codebuddyPermissionMode) === engineMode && entry) {
				entry.mode = engineMode;
			}
		} catch {}
	}

	getContextWindow(): number | undefined {
		return this.lastContextWindow > 0 ? this.lastContextWindow : undefined;
	}

	override async listModels(): Promise<Array<{ id: string; name: string }>> {
		// 优先返回会话创建时缓存的模型列表，避免额外 session/new 产生副作用会话
		if (this.cachedModels.length > 0) return [...this.cachedModels];
		try {
			const proc = await this.ensureAcpReady();
			const created = await this.sendRpc<{
				sessionId?: string;
				models?: {
					availableModels?: Array<{ modelId?: string; name?: string; _meta?: { credits?: string } }>;
				};
			}>(proc, "session/new", { cwd: this.cwd, mcpServers: [] });
			const models = (created?.models?.availableModels ?? [])
				.filter((m) => typeof m.modelId === "string" && m.modelId.length > 0)
				.map((m) => ({
					id: m.modelId as string,
					name: m.name || (m.modelId as string),
					credits: parseCredits(m._meta?.credits),
				}));
			if (models.length > 0) this.cachedModels = models;
			if (created?.sessionId) this.processHasSession = true;
			// 仅用于探测模型目录的临时进程若尚未承载正式会话，立即清理，避免后续 resumeSession 串用其 AcpView
			if (this.activeTurns.size === 0 && this.loadedSessions.size === 0) {
				this.stopPersistentProcess();
			}
			return [...models];
		} catch {
			return [];
		}
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	private scheduleIdleTimer(): void {
		this.clearIdleTimer();
		touchPersistentEngine(this, {
			isBusy: () => this.activeTurns.size > 0,
			stop: () => this.stopPersistentProcess(),
		});
		const timeoutMs = getEngineIdleTimeoutMs();
		if (timeoutMs <= 0) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			if (this.activeTurns.size === 0) this.stopPersistentProcess();
		}, timeoutMs);
		this.idleTimer.unref?.();
	}

	/** 清理当前所有未完成的 RPC 请求与常驻 ACP 子进程。 */
	stopPersistentProcess(): void {
		this.clearIdleTimer();
		unregisterPersistentEngine(this);
		const proc = this.activeProcess;
		this.activeProcess = null;
		this.activeSpawnCwd = null;
		this.initPromise = null;
		this.loadedSessions.clear();
		this.processHasSession = false;
		this.mainTurnSessionId = null;
		this.pendingElicitations.clear();
		this.pendingAskUserPermissions.clear();

		for (const [, entry] of this.pendingRpcs) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(new Error("CodeBuddy ACP 进程已停止"));
		}
		this.pendingRpcs.clear();

		for (const turn of this.activeTurns.values()) {
			if (turn.activityTimer) clearInterval(turn.activityTimer);
			turn.resolve?.();
		}
		this.activeTurns.clear();

		if (!proc) return;
		try {
			if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end();
		} catch {}

		const killTimer = setTimeout(() => {
			try {
				if (proc.exitCode === null && !proc.killed) {
					if (process.platform === "win32") {
						if (proc.pid !== undefined) killPidTree(proc.pid);
					} else if (proc.pid !== undefined) {
						try {
							process.kill(-proc.pid, "SIGTERM");
						} catch {
							proc.kill("SIGTERM");
						}
					} else {
						proc.kill("SIGTERM");
					}
				}
			} catch {}
		}, 1500);
		killTimer.unref?.();
	}

	/** 发送 JSON-RPC 通知（无须等待响应）。 */
	private sendNotification(proc: ChildProcess | null, method: string, params?: Record<string, unknown>): void {
		if (!proc?.stdin?.writable) return;
		try {
			proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
		} catch {}
	}

	/** 发送 JSON-RPC 请求并等待响应。 */
	private sendRpc<T = unknown>(
		proc: ChildProcess | null,
		method: string,
		params?: Record<string, unknown>,
		timeoutMs: number = RPC_TIMEOUT_MS,
	): Promise<T> {
		if (!proc?.stdin?.writable) {
			return Promise.reject(new Error("CodeBuddy ACP stdin 不可写"));
		}
		const stdin = proc.stdin;
		const id = this.nextRpcId++;
		return new Promise<T>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							if (this.pendingRpcs.delete(id)) {
								reject(new Error(`ACP 请求超时 (${method})`));
							}
						}, timeoutMs)
					: null;
			timer?.unref?.();
			this.pendingRpcs.set(id, {
				resolve: (val) => resolve(val as T),
				reject,
				timer,
			});
			try {
				stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
			} catch (err) {
				if (timer) clearTimeout(timer);
				this.pendingRpcs.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	/**
	 * 规避 CodeBuddy ACP 单进程 AcpView 跨会话复用卡死 Bug：
	 * 当常驻进程空闲、但已绑定过其他会话或存在未收尾的被取消 RPC 时，先重启干净进程再继续。
	 */
	private ensureCleanProcessForSession(targetSessionId: string | null): void {
		if (!this.activeProcess || this.activeTurns.size > 0) return;
		const hasUnfinishedRpc = this.pendingRpcs.size > 0;
		const switchingSession = this.processHasSession && (!targetSessionId || !this.loadedSessions.has(targetSessionId));
		if (hasUnfinishedRpc || switchingSession) {
			this.stopPersistentProcess();
		}
	}

	/** 确保常驻 ACP 子进程已启动并完成 initialize 握手。 */
	private async ensureAcpReady(): Promise<ChildProcess> {
		const existing = this.activeProcess;
		if (
			existing &&
			existing.exitCode === null &&
			!existing.killed &&
			existing.stdin?.writable &&
			this.initPromise &&
			this.activeSpawnCwd === this.cwd
		) {
			await this.initPromise;
			if (this.activeProcess === existing && existing.exitCode === null && this.activeSpawnCwd === this.cwd) {
				return existing;
			}
		}
		if (existing) this.stopPersistentProcess();

		const launch = resolveEngineCliLaunch("codebuddy-acp", {
			executablePath: this.executablePath,
			cwd: this.cwd,
		});
		const proc = spawnChild({
			cmd: launch.file,
			args: [...launch.args, "--acp", ...this.extraArgs],
			cwd: this.cwd,
			keepColor: true,
		}).child;

		this.activeProcess = proc;
		this.activeSpawnCwd = this.cwd;
		this.activeStderr = "";

		if (proc.stdin) proc.stdin.on("error", () => {});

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
					return;
				}
				this.handleAcpMessage(proc, msg);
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
			for (const turn of this.activeTurns.values()) {
				if (!turn.aborted) turn.sink?.onError(`CodeBuddy ACP 启动失败: ${err.message}`);
			}
			this.stopPersistentProcess();
		});

		proc.on("close", (code) => {
			if (this.activeProcess !== proc) return;
			const stderrHint = this.activeStderr.trim();
			for (const turn of this.activeTurns.values()) {
				if (!turn.aborted && !turn.completed) {
					const reason =
						code !== 0 && code !== null
							? ` (code ${code}): ${stderrHint || `Exit code ${code}`}`
							: "，连接在完成回包前关闭";
					turn.sink?.onError(`CodeBuddy ACP 进程退出${reason}`);
				}
			}
			this.stopPersistentProcess();
		});

		this.initPromise = this.sendRpc(proc, "initialize", {
			protocolVersion: 1,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
				elicitation: { form: {} },
				_meta: { "codebuddy.ai": { question: true } },
			},
			clientInfo: { name: "pi-web-ui", version: "1.0.0" },
		}).catch((err) => {
			if (this.activeProcess === proc) this.stopPersistentProcess();
			throw err;
		});

		await this.initPromise;
		return proc;
	}

	/** 处理 ACP 响应、流式通知与引擎发起的请求。 */
	private handleAcpMessage(proc: ChildProcess, msg: AcpJsonRpcMessage): void {
		// 1. JSON-RPC 响应
		if (msg.id !== undefined && msg.method === undefined) {
			const entry = this.pendingRpcs.get(msg.id);
			if (!entry) return;
			this.pendingRpcs.delete(msg.id);
			if (entry.timer) clearTimeout(entry.timer);
			if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
			else entry.resolve(msg.result);
			return;
		}

		// 2. 引擎发起的客户端请求
		if (msg.method && msg.id !== undefined) {
			this.markTurnActivity(msg.params?.sessionId);
			if (msg.method === "session/request_permission") {
				const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
				// 仅选 allow_once 或通用 allow，禁止选 allow_always 污染永久权限
				const isAllowOnceOrGeneric = (o: AcpPermissionOption) => {
					const key = String(o.kind || o.optionId || "");
					return !/reject|deny|allow_always/i.test(key) && /(?:^|_)allow(?:_|$)/i.test(key);
				};
				const allowOpt =
					options.find((o) => /^allow_once$/i.test(String(o.kind || o.optionId || ""))) ||
					options.find(isAllowOnceOrGeneric);
				const toolCall = msg.params?.toolCall;
				const toolName =
					(typeof toolCall?._meta?.["codebuddy.ai/toolName"] === "string"
						? (toolCall._meta["codebuddy.ai/toolName"] as string)
						: undefined) ?? toolCall?.title;
				if (toolName === "AskUserQuestion") {
					this.handleAskUserPermission(proc, msg.id, msg.params, allowOpt?.optionId);
					return;
				}
				// autoPick：驱动直接替用户勾选「一次性允许」（allow_once / allow，不选 allow_always），不发前端。
				if (codebuddyPermissionMode === AUTOPICK_MODE && proc.stdin?.writable && allowOpt?.optionId) {
					try {
						proc.stdin.write(
							JSON.stringify({
								jsonrpc: "2.0",
								id: msg.id,
								result: { outcome: { outcome: "selected", optionId: allowOpt.optionId } },
							}) + "\n",
						);
					} catch {}
					return;
				}
				// 非 autoPick 模式（含 bypassPermissions）：不再静默放行兜底，只要连到前端审批通道就弹审批卡；
				// 无审批通道（后台/已中断回合）时返回 cancelled，既不偷偷放行也不卡死进程。
				const sid = msg.params?.sessionId || this.activeSessionId || "";
				const turn = (sid ? this.activeTurns.get(sid) : undefined) ?? this.activeTurns.values().next().value;
				const sink = turn && !turn.aborted ? turn.sink : undefined;
				if (sink?.supportsApproval === true && typeof sink.onApprovalRequest === "function") {
					const requestId = `cbperm:${++this.permissionSeq}`;
					this.pendingPermissions.set(requestId, { rpcId: msg.id, proc, options, toolName: toolName || "tool" });
					// CodeBuddy request_permission 实测把工具入参放在 toolCall.rawInput（而非 _meta["codebuddy.ai/input"]），
					// 依次兼容 rawInput / input / args / _meta / 流式缓存，避免审批弹窗参数为空对象 {}
					const callId = toolCall?.toolCallId || msg.params?.toolCallId || "";
					const cachedArgs = callId ? turn?.pendingToolArgs?.get(callId) : undefined;
					const raw =
						toolCall?.rawInput ??
						toolCall?.input ??
						toolCall?.args ??
						toolCall?._meta?.["codebuddy.ai/input"] ??
						cachedArgs;
					const paramsObj =
						raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
					sink.onApprovalRequest(requestId, toolName || "tool", paramsObj, {
						suggestions: options,
						disableEdit: true,
					});
					return;
				}
				if (proc.stdin?.writable) {
					try {
						proc.stdin.write(
							JSON.stringify({
								jsonrpc: "2.0",
								id: msg.id,
								result: { outcome: { outcome: "cancelled" } },
							}) + "\n",
						);
					} catch {}
				}
				return;
			}
			if (msg.method === "elicitation/create") {
				this.handleElicitationCreate(proc, msg.id, msg.params);
				return;
			}
			return;
		}

		// 3. 流式通知（忽略 CodeBuddy 专属通知：_codebuddy.ai/command、_codebuddy.ai/modResidentInvalidate）
		if (msg.method === "session/update" && msg.params?.update) {
			const update = msg.params.update;
			const sid = msg.params.sessionId;
			let turn = sid ? this.activeTurns.get(sid) : undefined;
			if (!turn && !sid && this.activeTurns.size === 1) {
				turn = this.activeTurns.values().next().value;
			}
			if (!turn || turn.aborted || turn.completed) return;
			this.markTurnActivity(sid, turn);
			this.dispatchSessionUpdate(update, turn);
		}
	}

	/**
	 * 把 AskUserQuestion 的 session/request_permission 转发为原生问卷。
	 *
	 * 不能依赖 sink.onAskUser：生产 universal-session 的 sink 只接线了 onQuestionRequest，
	 * onAskUser 从未被赋值，旧实现因此直接把提问判为 cancelled（选项 UI 不会出现）。
	 * 这里改用已工作的 onQuestionRequest + respondQuestion 链路，答案由 respondQuestion 回写。
	 */
	private handleAskUserPermission(
		proc: ChildProcess,
		rpcId: number | string,
		params: AcpJsonRpcMessage["params"],
		allowOptionId: string | undefined,
	): void {
		const sid = params?.sessionId || this.activeSessionId || "";
		const toolCall = params?.toolCall;
		const toolCallId = toolCall?.toolCallId || params?.toolCallId || "";
		const turn = (sid ? this.activeTurns.get(sid) : undefined) ?? this.activeTurns.values().next().value;
		const rawQuestions = (toolCall?.rawInput as { questions?: unknown } | undefined)?.questions;
		const rawList = Array.isArray(rawQuestions) ? rawQuestions : [];
		const replyPermission = (result: unknown) => {
			if (!proc.stdin?.writable) return;
			try {
				proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result }) + "\n");
			} catch {}
		};

		if (
			!turn ||
			turn.aborted ||
			!turn.sink?.supportsQuestion ||
			!turn.sink.onQuestionRequest ||
			rawList.length === 0 ||
			!toolCallId
		) {
			replyPermission({ outcome: { outcome: "cancelled" } });
			return;
		}

		// 直接构造 UiQuestion：id 用 q_<idx>，与 resolveInterruption 的 answers key 对齐
		const questions: UiQuestion[] = [];
		for (let idx = 0; idx < rawList.length; idx++) {
			const q = rawList[idx] as {
				question?: unknown;
				header?: unknown;
				options?: Array<{ label?: unknown; description?: unknown }>;
			};
			const prompt = typeof q?.question === "string" && q.question.trim() ? q.question : `问题 ${idx + 1}`;
			const options: UiQuestionOption[] = Array.isArray(q?.options)
				? q.options
						.filter((o) => typeof o?.label === "string" && o.label.trim().length > 0)
						.map((o) => ({
							label: String(o.label),
							...(typeof o.description === "string" && o.description.trim()
								? { description: o.description.trim() }
								: {}),
						}))
				: [];
			questions.push({
				id: `q_${idx}`,
				question: prompt,
				...(typeof q?.header === "string" && q.header.trim() ? { header: q.header.trim() } : {}),
				...(options.length > 0 ? { options } : {}),
			});
		}

		const requestId = `cb-askuser-${++this.askUserSeq}-${String(rpcId)}`;
		this.pendingAskUserPermissions.set(requestId, { proc, rpcId, sid, toolCallId, allowOptionId, questions });
		turn.sink.onQuestionRequest(requestId, questions, { toolCallId });
	}

	/** 把 ACP elicitation/create 映射为 pi-web-ui 原生问卷，并挂载等待应答。 */
	private handleElicitationCreate(
		proc: ChildProcess,
		rpcId: number | string,
		params: AcpJsonRpcMessage["params"],
	): void {
		const fallbackError = (message: string) => {
			if (!proc.stdin?.writable) return;
			try {
				proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rpcId, error: { code: -32601, message } }) + "\n");
			} catch {}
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

		const requestId = `cb-elicit-${++this.elicitSeq}-${String(rpcId)}`;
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
	 * 将前端问卷答案回写为 ACP 响应。
	 * AskUserQuestion 的 permission 请求与 elicitation/create 共用本入口，按 requestId 分流。
	 */
	override async respondQuestion(
		requestId: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		_cancelReason?: string,
	): Promise<boolean> {
		// AskUserQuestion：先把答案回写 resolveInterruption，再放行原 permission 请求
		const permEntry = this.pendingAskUserPermissions.get(requestId);
		if (permEntry) {
			this.pendingAskUserPermissions.delete(requestId);
			const writePermission = (result: unknown): boolean => {
				if (!permEntry.proc.stdin?.writable) return false;
				try {
					permEntry.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: permEntry.rpcId, result }) + "\n");
					return true;
				} catch {
					return false;
				}
			};
			if (cancelled) {
				return writePermission({ outcome: { outcome: "cancelled" } });
			}
			// answers 与 UiQuestion.id（q_<idx>）一一对应，保持原协议的 key 格式
			const answerMap = new Map(answers.map((a) => [a.id, a]));
			const collected: Record<string, string> = {};
			for (const q of permEntry.questions) {
				const ans = answerMap.get(q.id);
				if (!ans) continue;
				const value = ans.custom?.trim() || (ans.selected ?? []).join(", ");
				if (value) collected[q.id] = value;
			}
			// 任一问题未作答即取消，保持与原 onAskUser 实现一致的语义
			if (Object.keys(collected).length !== permEntry.questions.length) {
				return writePermission({ outcome: { outcome: "cancelled" } });
			}
			try {
				await this.sendRpc(permEntry.proc, "_codebuddy.ai/resolveInterruption", {
					sessionId: permEntry.sid,
					toolCallId: permEntry.toolCallId,
					decision: "allow",
					answers: collected,
				});
			} catch {}
			return permEntry.allowOptionId
				? writePermission({ outcome: { outcome: "selected", optionId: permEntry.allowOptionId } })
				: writePermission({ outcome: { outcome: "cancelled" } });
		}

		const entry = this.pendingElicitations.get(requestId);
		if (!entry) return false;
		this.pendingElicitations.delete(requestId);
		if (!entry.proc.stdin?.writable) return false;

		if (cancelled) {
			try {
				entry.proc.stdin.write(
					JSON.stringify({ jsonrpc: "2.0", id: entry.rpcId, result: { action: "cancel" } }) + "\n",
				);
				return true;
			} catch {
				return false;
			}
		}

		const content: Record<string, unknown> = {};
		const answerMap = new Map(answers.map((a) => [a.id, a]));
		for (const [key, prop] of Object.entries(entry.schemaProps)) {
			if (key.endsWith("_other") && Object.prototype.hasOwnProperty.call(entry.schemaProps, key.slice(0, -6))) {
				continue;
			}
			const ans = answerMap.get(key);
			if (!ans) continue;
			const optMap = entry.labelToConst.get(key);
			const selected = (ans.selected ?? []).filter((s) => typeof s === "string" && s.trim().length > 0);
			const mapped = selected.map((sel) => optMap?.get(sel) ?? sel);
			const customText = typeof ans.custom === "string" ? ans.custom.trim() : "";
			const hasOtherField = Object.prototype.hasOwnProperty.call(entry.schemaProps, `${key}_other`);

			if (prop.type === "array") {
				if (mapped.length > 0) content[key] = mapped;
				if (customText && hasOtherField) content[`${key}_other`] = customText;
			} else {
				if (mapped.length > 0) content[key] = mapped[0];
				else if (customText && !hasOtherField) content[key] = customText;
				if (customText && hasOtherField) content[`${key}_other`] = customText;
			}
		}

		try {
			entry.proc.stdin.write(
				JSON.stringify({ jsonrpc: "2.0", id: entry.rpcId, result: { action: "accept", content } }) + "\n",
			);
			return true;
		} catch {
			return false;
		}
	}

	/** 构建发送给 session/prompt 的内容块（内联图片 + 其余附件说明）。 */
	private buildPromptBlocks(prompt: string, attachments?: PromptAttachment[]): AcpContentBlock[] {
		const notes: string[] = [];
		const imageBlocks: AcpContentBlock[] = [];
		for (const att of attachments ?? []) {
			const image = decodeInlineImage(att);
			if (image) {
				imageBlocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
				continue;
			}
			const note = describeCliAttachment(att);
			if (note) notes.push(note);
		}
		const effectivePrompt = notes.length > 0 ? `${prompt}\n\n[Attachments]\n${notes.join("\n")}` : prompt;
		return [{ type: "text", text: effectivePrompt }, ...imageBlocks];
	}

	/** 将一条 ACP session/update 转换为宿主事件。 */
	private dispatchSessionUpdate(update: AcpSessionUpdate, turn: AcpActiveTurn): void {
		const sink = turn.sink;
		if (!sink) return;
		const kind = String(update.sessionUpdate ?? "");

		if (kind === "agent_thought_chunk") {
			turn.inTextBlock = false;
			const text = !Array.isArray(update.content) ? update.content?.text : undefined;
			if (typeof text === "string" && text.length > 0) sink.onThinkingDelta(text);
			return;
		}

		if (kind === "agent_message_chunk") {
			const text = !Array.isArray(update.content) ? update.content?.text : undefined;
			if (typeof text === "string" && text.length > 0) {
				turn.inTextBlock = true;
				turn.streamedText += text;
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
				sink.onUserMessageChunk?.(text);
			}
			return;
		}

		if (kind === "tool_call" || kind === "tool_call_update") {
			turn.inTextBlock = false;
			const callId = String(update.toolCallId ?? (kind === "tool_call" ? `cb_call_${Date.now()}` : ""));
			if (!callId) return;
			// CodeBuddy 工具名在 _meta["codebuddy.ai/toolName"]，退回 title/name
			const metaToolName =
				typeof update._meta?.["codebuddy.ai/toolName"] === "string"
					? (update._meta["codebuddy.ai/toolName"] as string)
					: undefined;
			const toolName = String(metaToolName ?? update.name ?? update.title ?? "tool");
			turn.labeledToolCallIds ??= new Set();
			if (!turn.labeledToolCallIds.has(callId) && toolName) {
				turn.labeledToolCallIds.add(callId);
				turn.pendingStepTools ??= [];
				turn.pendingStepTools.push(toolName);
			}
			const args = (update.input ?? update.rawInput ?? update.args ?? {}) as Record<string, unknown>;
			const status = String(update.status ?? "");
			const argsComplete =
				update._meta?.["codebuddy.ai/toolArgumentsComplete"] === true ||
				status === "pending" ||
				status === "completed" ||
				status === "failed";
			const hasNonEmptyArgs = Boolean(args && typeof args === "object" && Object.keys(args).length > 0);
			if (hasNonEmptyArgs) {
				turn.pendingToolArgs ??= new Map();
				turn.pendingToolArgs.set(callId, args);
			}
			// CodeBuddy 首个 tool_call(in_progress) 入参常为空对象 {}，随后流式补全 rawInput，
			// 在 pending / toolArgumentsComplete 时才给出完整入参；延迟到参数就绪再开卡，避免卡片停在 {}。
			if (
				!turn.seenToolStarts.has(callId) &&
				(argsComplete ||
					update.rawOutput !== undefined ||
					(kind === "tool_call" && status !== "in_progress" && hasNonEmptyArgs))
			) {
				turn.seenToolStarts.add(callId);
				const resolvedArgs = hasNonEmptyArgs ? args : (turn.pendingToolArgs?.get(callId) ?? {});
				sink.onToolStart(callId, toolName, resolvedArgs);
			}
			if (kind === "tool_call") return;

			// 参数尚未完成且无 rawOutput 时，content 里是流式拼装入参的 JSON 片段，不当作工具输出推送
			if (!argsComplete && update.rawOutput === undefined) {
				return;
			}

			const partial = extractCodebuddyToolOutput(update);
			if (status !== "completed" && status !== "failed") {
				if (partial) {
					const prevPartial = turn.pendingToolOutputs.get(callId) ?? "";
					if (partial !== prevPartial) {
						turn.pendingToolOutputs.set(callId, partial);
						const delta = prevPartial && partial.startsWith(prevPartial) ? partial.slice(prevPartial.length) : partial;
						if (delta) sink.onToolUpdate?.(callId, delta);
					}
				}
				return;
			}
			if (!turn.seenToolEnds.has(callId)) {
				turn.seenToolEnds.add(callId);
				const content = partial || turn.pendingToolOutputs.get(callId) || "";
				const isError = status === "failed";
				sink.onToolEnd(callId, isError ? { error: content } : { output: content });
			}
			return;
		}

		if (kind === "usage_update") {
			let updated = false;
			const metaObj =
				update._meta && typeof update._meta === "object" ? (update._meta as Record<string, unknown>) : undefined;
			// codebuddy --acp 在首字返回前会发仅含 usageByCategory 的本地预估 used（tools 估算偏高约 20K），非真实模型用量，予以跳过
			const isCategoryEstimateOnly =
				Boolean(metaObj?.["codebuddy.ai/usageByCategory"]) && !metaObj?.usage && !metaObj?.["codebuddy.ai/usage"];
			if (!isCategoryEstimateOnly && typeof update.used === "number" && update.used > 0) {
				turn.contextTokens = update.used;
				updated = true;
			}
			// 宿主带 usage 的 usage_update 里 used 仍是本地预估（实测偏高约 17 倍），
			// 以真实请求量 prompt_tokens(含缓存) + completion_tokens 覆盖，避免首轮上下文虚高
			const realUsage = resolveUsageMetaObject(update);
			const realPrompt = realUsage?.prompt_tokens;
			const realCompletion = realUsage?.completion_tokens;
			if (typeof realPrompt === "number" && Number.isFinite(realPrompt) && realPrompt > 0) {
				turn.contextTokens =
					realPrompt + (typeof realCompletion === "number" && Number.isFinite(realCompletion) ? realCompletion : 0);
				updated = true;
			}
			if (typeof update.size === "number" && update.size > 0) {
				turn.contextWindow = update.size;
				this.lastContextWindow = update.size;
				updated = true;
			}
			const stepUsage = extractCodebuddyStepUsage(update);
			if (stepUsage) {
				turn.stepUsages ??= new Map();
				turn.stepLabels ??= new Map();
				const reqKey =
					typeof update._meta?.["codebuddy.ai/requestId"] === "string"
						? (update._meta["codebuddy.ai/requestId"] as string)
						: `step_${turn.stepUsages.size + 1}`;
				turn.stepUsages.set(reqKey, stepUsage);
				const tools = turn.pendingStepTools?.splice(0) ?? [];
				const prevLabel = turn.stepLabels.get(reqKey);
				if (tools.length > 0) {
					const joined = tools.join(" + ");
					turn.stepLabels.set(reqKey, prevLabel && prevLabel !== "回复" ? `${prevLabel} + ${joined}` : joined);
				} else if (!prevLabel) {
					turn.stepLabels.set(reqKey, "回复");
				}
				updated = true;
			}
			const cached = extractCodebuddyCachedReadTokens(update);
			if (cached !== undefined) turn.cachedReadTokens = cached;
			if (updated) {
				let turnInput = 0;
				let turnOutput = 0;
				let turnCacheRead = 0;
				const stepList: Array<{
					label: string;
					inputTokens: number;
					outputTokens: number;
					cacheReadTokens: number;
					cacheWriteTokens: number;
				}> = [];
				if (turn.stepUsages && turn.stepUsages.size > 0) {
					let idx = 1;
					for (const [reqKey, s] of turn.stepUsages.entries()) {
						turnInput += s.inputTokens;
						turnOutput += s.outputTokens;
						turnCacheRead += s.cacheReadTokens;
						stepList.push({
							label: turn.stepLabels?.get(reqKey) ?? `Step ${idx}`,
							inputTokens: s.inputTokens,
							outputTokens: s.outputTokens,
							cacheReadTokens: s.cacheReadTokens,
							cacheWriteTokens: 0,
						});
						idx++;
					}
				}
				sink.onContextUsageUpdate?.({
					contextTokens: turn.contextTokens > 0 ? turn.contextTokens : undefined,
					contextWindow: turn.contextWindow > 0 ? turn.contextWindow : undefined,
					...(stepUsage
						? {
								lastRequestUsage: {
									inputTokens: stepUsage.inputTokens,
									outputTokens: stepUsage.outputTokens,
									cacheReadTokens: stepUsage.cacheReadTokens,
									cacheWriteTokens: 0,
								},
							}
						: {}),
					...(stepList.length > 0
						? {
								turnUsage: {
									inputTokens: turnInput,
									outputTokens: turnOutput,
									cacheReadTokens: turnCacheRead,
									cacheWriteTokens: 0,
								},
								stepUsages: stepList,
							}
						: {}),
				});
			}
		}
	}

	/** 确保当前 ACP 进程已加载或创建对应 session，并应用模型与思考深度配置。 */
	private async prepareSession(proc: ChildProcess, sink: AgentEventSink): Promise<{ sid: string; proc: ChildProcess }> {
		let activeProc = proc;
		let sid = this.activeSessionId;
		let entry = sid ? this.loadedSessions.get(sid) : undefined;

		if (!sid || !entry || entry.cwd !== this.cwd) {
			if (sid) {
				const resumePayload = { sessionId: sid, cwd: this.cwd, mcpServers: this.getMcpServers() };
				try {
					await this.sendRpc(activeProc, "session/resume", resumePayload);
				} catch (firstErr) {
					try {
						const retryProc =
							activeProc.exitCode === null && !activeProc.killed ? activeProc : await this.ensureAcpReady();
						await this.sendRpc(retryProc, "session/resume", resumePayload);
						activeProc = retryProc;
					} catch (retryErr) {
						const reason = retryErr instanceof Error ? retryErr.message : String(firstErr);
						throw new Error(`恢复历史会话失败（${sid}）：${reason}`);
					}
				}
			} else {
				const created = await this.sendRpc<{
					sessionId?: string;
					models?: {
						availableModels?: Array<{ modelId?: string; name?: string; _meta?: { credits?: string } }>;
					};
				}>(activeProc, "session/new", { cwd: this.cwd, mcpServers: this.getMcpServers() });
				sid = created?.sessionId ?? null;
				if (!sid) throw new Error("ACP session/new 未返回 sessionId");
				// 顺带缓存模型目录，listModels 无需再创建会话
				const models = (created?.models?.availableModels ?? [])
					.filter((m) => typeof m.modelId === "string" && m.modelId.length > 0)
					.map((m) => ({
						id: m.modelId as string,
						name: m.name || (m.modelId as string),
						credits: parseCredits(m._meta?.credits),
					}));
				if (models.length > 0) this.cachedModels = models;
				sink.onSessionStarted?.(sid);
			}
			entry = { cwd: this.cwd, modelId: "", effort: "", mode: "" };
			this.loadedSessions.set(sid, entry);
			this.processHasSession = true;
		}

		const bareModel = this.currentModel.includes("/")
			? this.currentModel.slice(this.currentModel.indexOf("/") + 1)
			: this.currentModel;
		if (bareModel && bareModel !== "default" && bareModel !== entry.modelId) {
			try {
				await this.sendRpc(activeProc, "session/set_model", { sessionId: sid, modelId: bareModel });
				entry.modelId = bareModel;
				entry.effort = "";
			} catch {}
		}

		const modelHasEffortSuffix = /-(low|medium|high|xhigh|max)$/i.test(bareModel);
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
				} catch {}
			}
		}

		// 应用 UI 选择的权限模式：新会话或模式变化时下发 session/set_mode。
		// autoPick 是驱动虚拟模式，引擎侧用 default（会发权限请求）再由驱动自动勾选允许。
		await this.applyEnginePermissionMode(activeProc, sid);

		return { sid, proc: activeProc };
	}

	private completeTurn(turn: AcpActiveTurn, turnModel: string, res: AcpPromptResponse): void {
		if (turn.completed || turn.aborted || this.activeTurns.get(turn.sessionId) !== turn) return;
		turn.completed = true;
		const sink = turn.sink;
		if (!sink) {
			turn.resolve?.();
			return;
		}
		// 若底层未发出某工具的 completed/failed，补发结束事件
		for (const callId of turn.seenToolStarts) {
			if (!turn.seenToolEnds.has(callId)) {
				turn.seenToolEnds.add(callId);
				sink.onToolEnd(callId, { output: turn.pendingToolOutputs.get(callId) || "" });
			}
		}
		const aggregatedUsage = (() => {
			if (turn.stepUsages && turn.stepUsages.size > 0) {
				let inputTokens = 0;
				let outputTokens = 0;
				let cacheReadTokens = 0;
				for (const s of turn.stepUsages.values()) {
					inputTokens += s.inputTokens;
					outputTokens += s.outputTokens;
					cacheReadTokens += s.cacheReadTokens;
				}
				return { inputTokens, outputTokens, cacheReadTokens };
			}
			return turn.cachedReadTokens !== undefined ? { cacheReadTokens: turn.cachedReadTokens } : undefined;
		})();
		const contextTokens =
			turn.contextTokens > 0
				? turn.contextTokens
				: turn.cachedReadTokens !== undefined
					? turn.cachedReadTokens
					: undefined;
		sink.onTurnComplete({
			// CodeBuddy ACP 的 session/prompt 结果无 usage 字段；用量统计来自 usage_update._meta.usage，缺失时留空不伪造
			usage: aggregatedUsage,
			contextTokens,
			contextWindow: turn.contextWindow > 0 ? turn.contextWindow : undefined,
			model: turnModel,
			sessionId: turn.sessionId,
			stopReason: typeof res.stopReason === "string" && res.stopReason ? res.stopReason : undefined,
		});
		turn.resolve?.();
	}

	/** 更新真实 ACP 活动时间；权限请求、工具进度与模型输出均算活动。 */
	private markTurnActivity(sessionId?: string, knownTurn?: AcpActiveTurn): void {
		const turn = knownTurn ?? (sessionId ? this.activeTurns.get(sessionId) : undefined);
		if (!turn || turn.completed || turn.aborted) return;
		turn.lastActivityAt = Date.now();
		turn.startupNotified = true;
	}

	/** 仅在空闲超阈值后按节流间隔异步对账本地完成记录，避免每秒同步读盘阻塞事件循环。 */
	private readonly historyParseCache = new Map<
		string,
		{ mtimeMs: number; size: number; messages: Array<Record<string, unknown>> }
	>();

	private startTurnWatchdog(turn: AcpActiveTurn, turnModel: string): void {
		let lastReconcileAt = 0;
		turn.activityTimer = setInterval(() => {
			if (turn.completed || turn.aborted || this.activeTurns.get(turn.sessionId) !== turn) return;
			const now = Date.now();
			const idleMs = now - turn.lastActivityAt;
			if (!turn.startupNotified && now - turn.startedAt >= PROMPT_STARTUP_CHECK_MS) {
				turn.startupNotified = true;
				turn.sink?.onTurnStatus?.("warning", "CodeBuddy 尚未返回事件，正在核对执行状态；不会自动重发，以免重复执行。");
			}
			const shouldReconcile =
				idleMs >= PROMPT_RECONCILE_IDLE_MS && now - lastReconcileAt >= PROMPT_RECONCILE_INTERVAL_MS;
			if (!shouldReconcile && idleMs < PROMPT_ACTIVITY_TIMEOUT_MS) return;
			lastReconcileAt = now;
			void this.reconcileCompletedTurn(turn, turnModel).then(() => {
				if (turn.completed || turn.aborted) return;
				const waitingForTool = turn.seenToolStarts.size !== turn.seenToolEnds.size;
				const waitingForUser =
					this.pendingPermissions.size > 0 ||
					this.pendingElicitations.size > 0 ||
					this.pendingAskUserPermissions.size > 0;
				if (!waitingForTool && !waitingForUser && Date.now() - turn.lastActivityAt >= PROMPT_ACTIVITY_TIMEOUT_MS) {
					this.sendNotification(this.activeProcess, "session/cancel", { sessionId: turn.sessionId });
					turn.sink?.onError("CodeBuddy ACP 连续 90 秒无活动且未找到完成记录，已取消本轮；请手动重试。");
					turn.aborted = true;
					turn.resolve?.();
				}
			});
		}, PROMPT_ACTIVITY_CHECK_MS);
		turn.activityTimer.unref?.();
	}

	/**
	 * 从本地落盘的 CLI 历史中找回本轮已完成的最终回复。
	 * 实测：真实答案可能写在另一个会话文件（进程重启换了 sessionId），且 rawUsage 嵌在 providerData 内。
	 * 策略：先在本会话按「本轮原文 + 同一 requestId」匹配；本会话无最终答案时，
	 * 再按「本轮原文 + 时间窗口」跨会话查找；有多个候选时不猜测，继续等待真实回包或超时兜底。
	 * @returns 需补发的文本增量；null 表示未找到明确完成记录，"" 表示已完成但文本已全部流式送出。
	 */
	private async readCompletedRecovery(turn: AcpActiveTurn): Promise<string | null> {
		type Msg = Record<string, unknown>;
		const readMessages = async (path: string): Promise<Msg[]> => {
			try {
				const st = await stat(path);
				const cached = this.historyParseCache.get(path);
				if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
					return cached.messages;
				}
				const content = await readFile(path, "utf8");
				const messages = content
					.split(/\r?\n/)
					.filter((line) => line.trim())
					.flatMap((line) => {
						try {
							return [JSON.parse(line) as Msg];
						} catch {
							return [];
						}
					});
				if (this.historyParseCache.size >= HISTORY_PARSE_CACHE_MAX) {
					const oldest = this.historyParseCache.keys().next().value;
					if (oldest) this.historyParseCache.delete(oldest);
				}
				this.historyParseCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, messages });
				return messages;
			} catch {
				return [];
			}
		};
		const userTextOf = (msg: Msg): string =>
			Array.isArray(msg.content)
				? (msg.content as Array<unknown>)
						.filter((b): b is { text?: unknown } => Boolean(b && typeof b === "object"))
						.map((b) => (typeof b.text === "string" ? b.text : ""))
						.filter((text) => !text.startsWith("<image_local_path>"))
						.join("\n")
						.trim()
				: "";
		/** 从同一历史文件中，按该用户消息找到最终完成回复，返回其相对已流式文本的增量。 */
		const finalDelta = (messages: Msg[], userMsg: Msg): string | null => {
			const requestId = (userMsg.providerData as { conversationRequestId?: unknown } | undefined)
				?.conversationRequestId;
			// 缺少 requestId 时无法区分同一文件内哪条 assistant 属于本轮，禁止误捞旧回合回复
			if (typeof requestId !== "string" || !requestId) return null;
			const answers = messages.filter((msg) => {
				if (msg.type !== "message" || msg.role !== "assistant" || msg.status !== "completed") return false;
				const data = (msg.providerData as { conversationRequestId?: unknown } | undefined)?.conversationRequestId;
				return data === requestId;
			});
			const last = answers.at(-1);
			if (!last) return null;
			const lastStep = (last.providerData as { stepSeq?: unknown } | undefined)?.stepSeq;
			const hasLaterToolCall = messages.some(
				(msg) =>
					msg.type === "function_call" &&
					(msg.providerData as { conversationRequestId?: unknown; stepSeq?: unknown } | undefined)
						?.conversationRequestId === requestId &&
					typeof lastStep === "number" &&
					typeof (msg.providerData as { stepSeq?: unknown } | undefined)?.stepSeq === "number" &&
					(msg.providerData as { stepSeq: number }).stepSeq > lastStep,
			);
			if (hasLaterToolCall) return null;
			const rawUsage = (
				last.providerData as { rawUsage?: { model_calls?: Array<{ finish_reason?: unknown }> } } | undefined
			)?.rawUsage;
			if (rawUsage?.model_calls?.at(-1)?.finish_reason !== "stop") return null;
			const text = Array.isArray(last.content)
				? (last.content as Array<unknown>)
						.filter((b): b is { text?: unknown } => Boolean(b && typeof b === "object"))
						.map((b) => (typeof b.text === "string" ? b.text : ""))
						.join("")
				: "";
			if (!text || text === turn.streamedText) return "";
			return text.startsWith(turn.streamedText) ? text.slice(turn.streamedText.length) : text;
		};

		// 1. 本会话文件：最近一条用户消息必须是本轮原文，再按同一 requestId 找回最终回复。
		//    同时记录本轮 user 消息的 conversationRequestId，作为跨会话兜底的归属标识。
		const ownPath = this.findSessionJsonlPath(turn.sessionId);
		const ownMessages = ownPath ? await readMessages(ownPath) : [];
		let ownTurnUser: Msg | null = null;
		for (let i = ownMessages.length - 1; i >= 0; i--) {
			const msg = ownMessages[i]!;
			if (msg.type !== "message" || msg.role !== "user") continue;
			// 最近一条用户消息不是本轮，禁止捞取旧答案。
			if (userTextOf(msg) !== turn.promptText.trim()) break;
			ownTurnUser = msg;
			const delta = finalDelta(ownMessages, msg);
			if (delta !== null) return delta;
			break;
		}

		// 2. 跨会话兜底：进程重启换 sessionId 时答案可能落在别的文件。
		//    仅凭「原文一致 + 时间窗口」会把并行会话里相同的短 prompt（如「继续」）误捞成自己的答案，
		//    因此本会话能确定 conversationRequestId 时，候选必须属于同一请求；
		//    本会话文件都找不到（真·孤儿答案）时退回原文 + 时间窗口，保留原有兜底能力。
		const rawOwnRequestId = (ownTurnUser?.providerData as { conversationRequestId?: unknown } | undefined)
			?.conversationRequestId;
		const ownRequestId = typeof rawOwnRequestId === "string" && rawOwnRequestId ? rawOwnRequestId : null;
		const windowStart = turn.startedAt - 60_000;
		const windowEnd = turn.startedAt + PROMPT_ACTIVITY_TIMEOUT_MS;
		const candidates: Array<{ delta: string; ts: number }> = [];
		try {
			for (const entry of await readdir(this.historyBaseDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const dir = join(this.historyBaseDir, entry.name);
				for (const file of await readdir(dir)) {
					if (!file.endsWith(".jsonl")) continue;
					const path = join(dir, file);
					if (path === ownPath) continue;
					try {
						if ((await stat(path)).mtimeMs < windowStart) continue;
					} catch {
						continue;
					}
					const messages = await readMessages(path);
					for (const msg of messages) {
						if (msg.type !== "message" || msg.role !== "user") continue;
						if (userTextOf(msg) !== turn.promptText.trim()) continue;
						// 本会话归属明确时，候选 user 消息必须属于同一请求，排除并行会话里相同的 prompt。
						if (ownRequestId) {
							const candidateRequestId = (msg.providerData as { conversationRequestId?: unknown } | undefined)
								?.conversationRequestId;
							if (candidateRequestId !== ownRequestId) continue;
						}
						const ts = typeof msg.timestamp === "number" ? msg.timestamp : 0;
						if (ts < windowStart || ts > windowEnd) continue;
						const delta = finalDelta(messages, msg);
						if (delta !== null) candidates.push({ delta, ts });
					}
				}
			}
		} catch {
			return null;
		}
		if (candidates.length === 0) return null;
		candidates.sort((a, b) => Math.abs(a.ts - turn.startedAt) - Math.abs(b.ts - turn.startedAt));
		return candidates[0]!.delta;
	}

	private async reconcileCompletedTurn(turn: AcpActiveTurn, turnModel: string): Promise<void> {
		if (turn.recoveryInFlight || turn.completed || turn.aborted) return;
		turn.recoveryInFlight = true;
		try {
			const text = await this.readCompletedRecovery(turn);
			if (text === null || this.activeTurns.get(turn.sessionId) !== turn || turn.completed || turn.aborted) return;
			if (text) turn.sink?.onTextDelta(text);
			this.completeTurn(turn, turnModel, { stopReason: "end_turn" });
		} catch {
			// 本地对账失败不影响正常 ACP 回包，保留后续重试与最终超时保护。
		} finally {
			turn.recoveryInFlight = false;
		}
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		const mySeq = ++this.turnSeq;
		const turnModel = this.currentModel;
		this.clearIdleTimer();

		const promptBlocks = this.buildPromptBlocks(prompt, attachments);
		let proc: ChildProcess;
		let sid: string;
		try {
			this.ensureCleanProcessForSession(this.activeSessionId);
			proc = await this.ensureAcpReady();
			({ sid, proc } = await this.prepareSession(proc, sink));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			sink.onError(`无法启动 CodeBuddy ACP: ${msg}。请确保已安装 codebuddy 并完成登录。`);
			return;
		}

		return new Promise<void>((resolve) => {
			const turn: AcpActiveTurn = {
				seq: mySeq,
				sessionId: sid,
				sink,
				aborted: false,
				completed: false,
				inTextBlock: false,
				contextTokens: 0,
				contextWindow: 0,
				seenToolStarts: new Set(),
				seenToolEnds: new Set(),
				pendingToolArgs: new Map(),
				pendingToolOutputs: new Map(),
				promptText: prompt,
				streamedText: "",
				startedAt: Date.now(),
				lastActivityAt: Date.now(),
				startupNotified: false,
				recoveryInFlight: false,
				resolve: () => {
					if (turn.activityTimer) clearInterval(turn.activityTimer);
					turn.activityTimer = undefined;
					if (this.activeTurns.get(sid) === turn) this.activeTurns.delete(sid);
					if (mySeq === this.turnSeq && this.mainTurnSessionId === sid) this.mainTurnSessionId = null;
					if (this.activeTurns.size === 0 && this.activeProcess && this.activeProcess.exitCode === null) {
						this.scheduleIdleTimer();
					}
					resolve();
				},
			};
			this.activeTurns.set(sid, turn);
			this.mainTurnSessionId = sid;
			this.activeSessionId = sid;
			this.startTurnWatchdog(turn, turnModel);

			// session/prompt 不设整轮固定超时；以流式活动、本地完成记录与进程退出为准。
			const promptRpcId = this.nextRpcId;
			turn.promptRpcId = promptRpcId;
			this.sendRpc<AcpPromptResponse>(proc, "session/prompt", { sessionId: sid, prompt: promptBlocks }, 0)
				.then((res) => {
					if (turn.aborted || mySeq !== this.turnSeq) {
						turn.resolve?.();
						return;
					}
					this.completeTurn(turn, turnModel, res ?? {});
				})
				.catch((err) => {
					if (turn.aborted || mySeq !== this.turnSeq || turn.completed) {
						turn.resolve?.();
						return;
					}
					const msg = err instanceof Error ? err.message : String(err);
					void this.reconcileCompletedTurn(turn, turnModel).then(() => {
						if (!turn.completed && !turn.aborted && this.activeTurns.get(sid) === turn) {
							sink.onError(`CodeBuddy ACP 执行失败: ${msg}`);
							turn.resolve?.();
						}
					});
				});
		});
	}

	/**
	 * 通过 CodeBuddy ACP 原生 session/steer 向运行中的会话注入插队消息，失败时由上层降级为排队发送。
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
			return { ok: false, reason: "CodeBuddy ACP 进程未运行" };
		}
		const contentBlocks = this.buildPromptBlocks(text, attachments);
		try {
			const res = await this.sendRpc<{ steered?: boolean; reason?: string }>(
				proc,
				"session/steer",
				{ sessionId, contentBlocks },
				5000,
			);
			if (res?.steered === true) {
				// CodeBuddy 消费 session/steer 后不会下发 user_message_chunk，主动回流以消掉前端插队气泡并转成正式 user 消息
				const activeTurn = this.activeTurns.get(sessionId);
				if (activeTurn?.sink?.onUserMessageChunk) {
					activeTurn.pendingSynthesizedSteers ??= [];
					activeTurn.pendingSynthesizedSteers.push(text.trim());
					activeTurn.sink.onUserMessageChunk(text);
				}
				return { ok: true };
			}
			const reason =
				res?.reason === "idle"
					? "当前会话已空闲"
					: res?.reason === "stale"
						? "当前请求已结束"
						: typeof res?.reason === "string" && res.reason
							? res.reason
							: "session/steer 未接受插队";
			return { ok: false, reason };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { ok: false, reason: msg };
		}
	}

	/** 从本机 ~/.codebuddy/projects 定位指定 sessionId 的持久化历史 jsonl 文件。 */
	private findSessionJsonlPath(sessionId: string): string | null {
		const baseDir = this.historyBaseDir;
		if (!existsSync(baseDir)) return null;
		const slug = this.cwd.replace(/^\/+/, "").replace(/[^a-zA-Z0-9._-]+/g, "-");
		if (slug) {
			const direct = join(baseDir, slug, `${sessionId}.jsonl`);
			if (existsSync(direct)) return direct;
		}
		try {
			for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const candidate = join(baseDir, entry.name, `${sessionId}.jsonl`);
				if (existsSync(candidate)) return candidate;
			}
		} catch {
			return null;
		}
		return null;
	}

	/** 从 CodeBuddy jsonl 历史中按 userTurnIndex / messageText 解析用户消息 id。 */
	private resolveUserMessageId(
		sessionId: string,
		options: { messageId: string; userTurnIndex: number; messageText?: string },
	): string | null {
		const jsonlPath = this.findSessionJsonlPath(sessionId);
		if (!jsonlPath) return null;
		let raw = "";
		try {
			raw = readFileSync(jsonlPath, "utf8");
		} catch {
			return null;
		}
		const userEntries: Array<{ id: string; text: string; cleanText: string }> = [];
		for (const line of raw.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const obj = JSON.parse(line) as {
					id?: unknown;
					type?: unknown;
					role?: unknown;
					content?: unknown;
				};
				if (obj.type !== "message" || obj.role !== "user" || typeof obj.id !== "string" || !obj.id) continue;
				let text = "";
				if (Array.isArray(obj.content)) {
					text = obj.content
						.filter((b): b is { text?: string } => Boolean(b && typeof b === "object"))
						.map((b) => (typeof b.text === "string" ? b.text : ""))
						.join("\n")
						.trim();
				} else if (typeof obj.content === "string") {
					text = obj.content.trim();
				}
				// CodeBuddy 会在带图片的用户消息中附加 <image_local_path>...</image_local_path>，比对前剥离以便匹配纯文本
				const cleanText = text.replace(/<image_local_path>[\s\S]*?<\/image_local_path>/g, "").trim();
				userEntries.push({ id: obj.id, text, cleanText });
			} catch {
				continue;
			}
		}
		if (userEntries.length === 0) return null;
		const targetText = typeof options.messageText === "string" ? options.messageText.trim() : "";
		if (targetText) {
			const isExact = (u: { text: string; cleanText: string }) => u.cleanText === targetText || u.text === targetText;
			const isFuzzy = (u: { text: string; cleanText: string }) =>
				u.cleanText.length > 0 && (u.cleanText.includes(targetText) || targetText.includes(u.cleanText));

			const idxMatch = userEntries[options.userTurnIndex];
			if (idxMatch && (isExact(idxMatch) || isFuzzy(idxMatch))) {
				return idxMatch.id;
			}

			// 索引错位或越界时，按与 userTurnIndex 距离最近的原则选取匹配项（优先精确匹配，其次包含匹配）
			const pickNearest = (predicate: (u: { text: string; cleanText: string }) => boolean): string | null => {
				let bestId: string | null = null;
				let bestDist = Infinity;
				for (let i = 0; i < userEntries.length; i++) {
					const u = userEntries[i]!;
					if (!predicate(u)) continue;
					const dist = Math.abs(i - options.userTurnIndex);
					if (dist <= bestDist) {
						bestDist = dist;
						bestId = u.id;
					}
				}
				return bestId;
			};

			const exactId = pickNearest(isExact);
			if (exactId) return exactId;
			const fuzzyId = pickNearest(isFuzzy);
			if (fuzzyId) return fuzzyId;
		}
		return userEntries[options.userTurnIndex]?.id ?? null;
	}

	/** 通过 CodeBuddy ACP session/fork 从现有会话分叉出新会话并返回新 sessionId。 */
	override async forkSession(sessionId: string, _atEntryId?: number): Promise<string> {
		if (!sessionId) return "";
		try {
			this.ensureCleanProcessForSession(sessionId);
			const proc = await this.ensureAcpReady();
			if (!this.loadedSessions.has(sessionId)) {
				try {
					await this.sendRpc(proc, "session/resume", {
						sessionId,
						cwd: this.cwd,
						mcpServers: this.getMcpServers(),
					});
					this.loadedSessions.set(sessionId, { cwd: this.cwd, modelId: "", effort: "", mode: "" });
					this.processHasSession = true;
				} catch {
					// 若会话已在运行时内存中则直接尝试 fork
				}
			}
			const res = await this.sendRpc<{ sessionId?: string }>(proc, "session/fork", {
				sessionId,
				cwd: this.cwd,
			});
			const newSid = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
			if (newSid) {
				this.loadedSessions.set(newSid, { cwd: this.cwd, modelId: "", effort: "", mode: "" });
				this.processHasSession = true;
			}
			return newSid;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.warn("[codebuddy-acp] forkSession failed:", msg);
			return "";
		}
	}

	/** 通过 _codebuddy.ai/session/rollback 回滚会话历史（inclusive=true 时走 resend_edit 用于编辑重发）。 */
	override async revertToTurn(
		sessionId: string,
		options: {
			messageId: string;
			userTurnIndex: number;
			messageTimestamp?: number;
			messageText?: string;
			inclusive?: boolean;
		},
	): Promise<{ ok: boolean; reason?: string }> {
		if (!sessionId) {
			return { ok: false, reason: "缺少 sessionId" };
		}
		const targetMessageId = this.resolveUserMessageId(sessionId, options);
		if (!targetMessageId && !(options.inclusive && options.userTurnIndex === 0)) {
			return {
				ok: false,
				reason: `无法从 CodeBuddy 历史解析目标消息（userTurnIndex=${options.userTurnIndex}）`,
			};
		}
		try {
			this.ensureCleanProcessForSession(sessionId);
			const proc = await this.ensureAcpReady();
			if (!this.loadedSessions.has(sessionId)) {
				try {
					await this.sendRpc(proc, "session/resume", {
						sessionId,
						cwd: this.cwd,
						mcpServers: this.getMcpServers(),
					});
					this.loadedSessions.set(sessionId, { cwd: this.cwd, modelId: "", effort: "", mode: "" });
					this.processHasSession = true;
				} catch {
					// 忽略预加载失败，继续尝试 rollback
				}
			}
			const params: Record<string, unknown> = {
				sessionId,
				files: false,
				...(targetMessageId ? { targetMessageId } : { forkPointId: null }),
				...(options.inclusive ? { reason: "resend_edit" } : {}),
			};
			const res = await this.sendRpc<{ applied?: boolean; error?: string }>(
				proc,
				"_codebuddy.ai/session/rollback",
				params,
			);
			if (res?.applied === true) {
				this.activeSessionId = sessionId;
				return { ok: true };
			}
			return {
				ok: false,
				reason: typeof res?.error === "string" && res.error ? res.error : "CodeBuddy 回滚未生效",
			};
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return { ok: false, reason: msg };
		}
	}

	async abort(): Promise<void> {
		this.turnSeq++;
		this.clearIdleTimer();
		// 中断时把未答复的权限请求与交互问卷显式取消，避免引擎一直等待答复。
		for (const [requestId, entry] of this.pendingPermissions) {
			if (entry.proc.stdin?.writable) {
				try {
					entry.proc.stdin.write(
						JSON.stringify({
							jsonrpc: "2.0",
							id: entry.rpcId,
							result: { outcome: { outcome: "cancelled" } },
						}) + "\n",
					);
				} catch {}
			}
			this.pendingPermissions.delete(requestId);
		}
		for (const [requestId, entry] of this.pendingAskUserPermissions) {
			if (entry.proc.stdin?.writable) {
				try {
					entry.proc.stdin.write(
						JSON.stringify({
							jsonrpc: "2.0",
							id: entry.rpcId,
							result: { outcome: { outcome: "cancelled" } },
						}) + "\n",
					);
				} catch {}
			}
			this.pendingAskUserPermissions.delete(requestId);
		}
		for (const [requestId, entry] of this.pendingElicitations) {
			if (entry.proc.stdin?.writable) {
				try {
					entry.proc.stdin.write(
						JSON.stringify({
							jsonrpc: "2.0",
							id: entry.rpcId,
							result: { action: "cancel" },
						}) + "\n",
					);
				} catch {}
			}
			this.pendingElicitations.delete(requestId);
		}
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
		}
		if (proc && turn?.promptRpcId !== undefined) {
			const cancelledRpcId = turn.promptRpcId;
			const killFallback = setTimeout(() => {
				if (this.activeProcess === proc && this.pendingRpcs.has(cancelledRpcId) && this.activeTurns.size === 0) {
					this.stopPersistentProcess();
				}
			}, 5000);
			killFallback.unref?.();
		}
	}
}
