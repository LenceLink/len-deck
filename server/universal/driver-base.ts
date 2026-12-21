import type {
	PromptAttachment,
	AgentEngineCapabilities,
	SlashCommandInfo,
	UiQuestion,
	QuestionAnswer,
} from "../protocol.js";
import { DEFAULT_UNIVERSAL_CAPABILITIES, mapDriverCapabilitiesToEngine } from "../engine-capabilities.js";

export interface AgentCapabilities {
	supportsTreeFork?: boolean;
	supportsHistoryEdit?: boolean;
	supportsToolPromptOverride?: boolean;
	supportsModelSwitch?: boolean;
	supportsThinkingLevels?: boolean;
	supportsAskUser?: boolean;
	nativeAskUser?: boolean;
	supportsSubagents?: boolean;
	mcpTransport?: "http" | "stdio" | "none";
	systemPromptChannel?: "append-flag" | "turn-prefix" | "none";
	/**
	 * 流式中发送新消息时默认排队、不中途打断当前生成。
	 * 用于驱动不支持真正 steer（无 steerTurn）且希望保守处理的引擎，避免硬编码引擎名。
	 */
	steerAsQueue?: boolean;
}

export interface InternalMcpEndpoint {
	url: string;
	token: string;
}

export interface DriverModelInfo {
	id: string;
	name: string;
	credits?: string;
	provider?: string;
	reasoning?: boolean;
	vision?: boolean;
	input?: readonly string[];
	supportedThinkingLevels?: readonly string[];
	defaultThinkingLevel?: string;
	contextWindow?: number;
	contextWindowSource?: "discovered" | "override" | "unknown";
	discoverySource?: "discovered" | "override" | "cache" | "builtin";
}

export interface AgentTurnUsage {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	costUSD?: number;
	contextTokens?: number;
	contextWindow?: number;
}

export interface AgentTurnMeta {
	usage?: AgentTurnUsage;
	model?: string;
	costUSD?: number;
	contextTokens?: number;
	contextWindow?: number;
	sessionId?: string;
	/** 底层引擎返回的轮次终止原因（如 end_turn / cancelled / refusal / error） */
	stopReason?: string;
}

export interface DriverContextUsageUpdate {
	contextTokens?: number;
	contextWindow?: number;
	/** 原生引擎步级统计到的本轮首字延迟（毫秒，可选） */
	ttftMs?: number;
	/** 原生引擎步级统计到的本轮纯生成耗时（毫秒，可选；存在时优先于本地 delta 墙钟） */
	genDurationMs?: number;
	lastRequestUsage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	};
	turnUsage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	};
	stepUsages?: Array<{
		label: string;
		source?: "bili";
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	}>;
	/** 本轮实时费用（USD，来自引擎流式 costSummary） */
	costUSD?: number;
}

export interface DriverHookEvent {
	/** 唯一调用 ID（用于与 toolResult 匹配与幂等去重） */
	callId: string;
	/** Hook 事件名，例如 PreInvocation / PostInvocation / PreToolUse / PostToolUse / Stop */
	hookEvent: string;
	/** Hook 注入或输出的完整内容 */
	message: string;
	/** Hook 在 transcript 中的时间戳（毫秒，可选） */
	timestamp?: number;
	/** 相对步骤的时机：before 插回对应步骤首块前；after 追加到末尾 */
	phase: "before" | "after";
}

export interface AgentEventSink {
	onSessionStarted?(sessionId: string): void;
	onTextDelta(delta: string): void;

	onThinkingDelta(delta: string): void;

	/** 引擎消费了中途插队（steer）的用户消息并推送回流文本时触发 */
	onUserMessageChunk?(text: string): void;

	/** 中途插队（steer）在确认窗后被引擎迟到拒绝时触发，用于提示用户避免静默丢消息 */
	onSteerRejected?(text: string, reason: string): void;

	onToolStart(callId: string, toolName: string, args: Record<string, unknown>): void;

	onToolArgsUpdate?(callId: string, args: Record<string, unknown>, toolName?: string): void;

	onToolUpdate?(callId: string, outputDelta: string): void;

	onToolEnd(callId: string, result: { output?: string; error?: string }): void;

	/**
	 * 引擎旁路观测到的 Hook 事件（如 agy transcript 中的 PreInvocation / PostInvocation）。
	 * 允许滞后落盘时按步骤锚点原地插回对应步骤首块之前，不阻塞流式输出。
	 */
	onHookEvent?(hook: DriverHookEvent): void;

	onAskUser?(
		questionId: string,
		question: string,
		options?: Array<{ id: string; label: string; description?: string }>,
	): Promise<{ selected: string[]; custom?: string }>;

	onAskUserQuestions?(
		questions: UiQuestion[],
		signal: AbortSignal,
	): Promise<import("../pending-question.js").QuestionResult>;

	onTurnComplete(meta?: AgentTurnMeta): void;

	/** 流式过程中引擎上报最新上下文占用（如 ACP usage_update）时触发 */
	onContextUsageUpdate?(usage: DriverContextUsageUpdate): void;

	/** 标准 ACP `plan` 更新或任务列表变更时触发 */
	onPlanUpdate?(entries: Array<{ content: string; status: string; priority?: string }>): void;

	/** 原生引擎上报后台任务列表快照变更时触发 */
	onBackgroundTasksUpdate?(
		tasks: Array<{
			taskId: string;
			name: string;
			command?: string;
			logPath?: string;
			since?: number;
			isDaemon?: boolean;
		}>,
	): void;

	/** 引擎回执延迟或卡顿时提示状态；只提示、不自动重发，避免重复执行。 */
	onTurnStatus?(level: "info" | "warning", text: string): void;

	/** 引擎运行时动态更新当前模型支持的思考强度档位时触发（如 ACP configOptions 下发 effort 列表）。 */
	onThinkingLevelsChanged?(levels: string[]): void;

	onError(err: Error | string): void;

	/**
	 * Explicit opt-in for permission prompts. A `typeof onApprovalRequest === "function"`
	 * check is not reliable here: the session wraps the sink in a Proxy whose `get` trap
	 * returns a function for *every* key, so a sink without approval wiring would still
	 * look like it has one — the call is then silently dropped and the CLI waits forever.
	 */
	supportsApproval?: boolean;

	/**
	 * The engine asks a human to approve one tool call (Claude Code's `can_use_tool`).
	 * The host must eventually call the driver's `respondApproval`; otherwise the engine
	 * keeps waiting for the answer and the turn never finishes.
	 */
	onApprovalRequest?(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		options?: { suggestions?: unknown[]; disableEdit?: boolean },
	): void;

	/** 显式声明支持交互式提问（如 ACP elicitation/create），避免被 Proxy 误判 */
	supportsQuestion?: boolean;

	/** 引擎向用户发起交互式问卷（如 ask_question -> elicitation/create），宿主须调用 respondQuestion 应答 */
	onQuestionRequest?(
		requestId: string,
		questions: UiQuestion[],
		options?: { toolCallId?: string; message?: string },
	): void;
}

export abstract class BaseAgentDriver {
	abstract readonly id: string;
	abstract readonly name: string;
	abstract readonly capabilities: AgentCapabilities;
	/** Inline images above this size are handed to the CLI as files instead (engine API limit). */
	readonly maxInlineImageBytes?: number;

	protected cwd: string;

	constructor(cwd: string) {
		this.cwd = cwd;
	}

	setCwd(cwd: string): void {
		this.cwd = cwd;
	}

	abstract sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void>;

	abstract abort(): Promise<void>;

	abstract createSession(): Promise<string>;

	abstract resumeSession(sessionId: string): Promise<void>;

	/** 当其他客户端更新了指定会话的磁盘状态时，清除本驱动内该会话的内存缓存，以便下次调用重新 resume */
	invalidateSession?(_sessionId: string): void;

	async forkSession?(_sessionId: string, _atEntryId?: number): Promise<string> {
		return "";
	}

	/**
	 * 原生回滚会话到指定用户消息轮次（默认回滚到该轮之前；inclusive=true 时保留该用户轮次并删掉其后续回复）。
	 *
	 * 返回值的三态契约：
	 * - `{ ok: true, newSessionId? }`：底层持久化历史已回滚，游标/进程状态也已刷新，上层可安全截断本地消息；
	 *   若携带 `newSessionId`，表示驱动通过原生按轮次分叉生成了截断后的新底层会话，上层需原地换绑 `driverSessionId`。
	 * - `{ ok: false }`（`mutated` 缺省或 false）：底层未发生任何改动，上层必须 fail-closed 并保留本地消息。
	 * - `{ ok: false, mutated: true }`：底层持久化历史已被回滚/裁剪，但游标刷新或进程重置失败。
	 *   上层必须截断本地消息并解绑重建上下文，避免界面与底层状态分裂。
	 */
	revertToTurn?(
		_sessionId: string,
		_options: {
			messageId: string;
			userTurnIndex: number;
			messageTimestamp?: number;
			messageText?: string;
			inclusive?: boolean;
		},
	): Promise<{ ok: boolean; reason?: string; mutated?: boolean; newSessionId?: string }>;

	/** 不中断当前生成，向进行中的会话注入一条插队（steer）消息 */
	steerTurn?(
		_sessionId: string,
		_text: string,
		_attachments?: PromptAttachment[],
	): Promise<{ ok: boolean; reason?: string }>;

	async listModels?(_forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		return [];
	}

	async setModel?(_modelId: string): Promise<void> {}

	setThinkingLevel?(_level: string): void {}

	setSystemPromptAppendix?(_appendix: string): void {}

	setInternalMcp?(_endpoint: InternalMcpEndpoint | null): void {}

	getSupportedThinkingLevels?(_modelId?: string): string[] {
		return ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	}

	getEngineCapabilities(): AgentEngineCapabilities {
		return mapDriverCapabilitiesToEngine(this.capabilities, DEFAULT_UNIVERSAL_CAPABILITIES);
	}

	abstract dispose(): Promise<void> | void;

	/** 返回当前驱动绑定的工作目录。 */
	getCwd(): string {
		return this.cwd;
	}

	/** 是否持有存活中的常驻后台子进程（供会话层多槽保活判断复用与清理死壳）。 */
	hasLiveProcess?(): boolean;

	async getSlashCommands?(): Promise<SlashCommandInfo[]> {
		return [];
	}

	async execSlashCommand?(
		_name: string,
		_args: string,
		_context?: {
			emitNotice?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
			emitUsageCard?: (payload: { text: string; usageData?: unknown; fetchedAt?: number }) => void;
			sink?: AgentEventSink;
		},
	): Promise<boolean> {
		return false;
	}

	getContextWindow?(): number | undefined;

	getSessionId?(): string | null | undefined;

	getActiveSessionId?(): string | null | undefined;

	compactSession?(_instructions?: string): Promise<{
		ok: boolean;
		summary?: string;
		checkpointSummary?: string;
		tokensBefore?: number;
		tokensAfter?: number;
		error?: string;
	}>;

	async getSkills?(): Promise<Array<{ name: string; description: string; filePath?: string }>> {
		return [];
	}

	/** Permission mode surfaced in the UI (Claude Code only); undefined = driver has no such setting. */
	permissionModeOptions?(): string[];

	currentPermissionMode?(): string;

	setPermissionMode?(_mode: string): void;

	/** Answer an engine permission request. Drivers without permission plumbing return false. */
	async respondApproval(
		_requestId: string,
		_decision: "approve" | "edit" | "deny",
		_editedParams?: Record<string, unknown>,
		_reason?: string,
	): Promise<boolean> {
		return false;
	}

	/** 应答引擎发起的交互式提问（如 ACP elicitation/create）；不支持的驱动返回 false */
	async respondQuestion(
		_requestId: string,
		_answers: QuestionAnswer[],
		_cancelled?: boolean,
		_cancelReason?: string,
	): Promise<boolean> {
		return false;
	}

	/** True when `/name` must be sent to the native CLI verbatim instead of pi's slash handlers. */
	handlesNativeSlashCommand?(name: string): boolean;

	/** True once after the driver's native slash command list changed (e.g. learned from CLI init). */
	consumeSlashCommandsChanged?(): boolean;

	/** 注册会话标题变更监听（由底层引擎异步推送，如 ACP session_info_update） */
	onSessionTitleUpdate?(_listener: (sessionId: string, title: string) => void): void;

	/** 无状态单次查询底层会话自动标题（不依赖 driver 存活态，供会话层首轮收尾后异步补查） */
	fetchSessionTitle?(_sessionId: string): Promise<string | null>;

	/** 按需一次性订阅新开会话的自动标题推送（严格白名单，不影响历史会话），返回退订函数 */
	watchSessionTitle?(_sessionId: string, _onTitle: (title: string) => void): () => void;
}
