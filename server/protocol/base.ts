/** 基础协议域：引擎能力、UI 消息/状态、附件与内联材料、命令与终端信息。 */
import type { ModelErrorReport } from "../model-error.js";
import type { PlanState, UiActionSuggestion, UiPendingQuestion, UiToolApproval } from "./interaction.js";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type QueueMode = "all" | "one-at-a-time";

/** 会话来源：用于全局会话模型区分人工对话、子代理、委派、定时任务与 Bot 私聊（缺省按 "user" 兼容）。 */
export type ConversationOrigin = "user" | "subagent" | "delegate" | "scheduler" | "bot";

/** 客户端对某个全局会话（Room）的附着权限：rw = 可写可控流，ro = 只读观战。 */
export type RoomAttachMode = "rw" | "ro";

export type ContextCategory =
	"systemPrompt" | "memoryFiles" | "tools" | "skills" | "toolResults" | "messages" | "other";

export interface ContextCategoryUsage {
	category: ContextCategory;
	tokens: number;
}

export interface UiTextBlock {
	type: "text";
	text: string;
	truncated?: boolean;
}

export interface UiThinkingBlock {
	type: "thinking";
	thinking: string;
	/** 该思考块自身的开始时间（ms）；历史消息缺省时前端回退到父消息时间 */
	timestamp?: number;
	/** 该思考块自身的耗时（ms）；仅实时流式测得，历史 transcript 无此数据时不伪造 */
	durationMs?: number;
}

export interface UiToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	argumentsText?: string;
	argumentsTruncated?: boolean;
}

export interface UiImageBlock {
	type: "image";
	dataUrl?: string;
	mimeType?: string;
}

export interface UiBashBlock {
	type: "bash";
	command: string;
	output: string;
	exitCode?: number;
	cancelled?: boolean;
	truncated?: boolean;
}

export type UiContentBlock =
	UiTextBlock | UiThinkingBlock | UiToolCallBlock | UiImageBlock | UiBashBlock | { type: string; [k: string]: unknown };

export interface UiMessage {
	id: string;
	role: string;
	content: UiContentBlock[];
	timestamp?: number;
	durationMs?: number;
	firstTokenAt?: number;
	ttftMs?: number;
	genDurationMs?: number;
	tokensPerSec?: number;
	usage?: {
		inputTokens?: number;
		outputTokens?: number;
		cacheReadTokens?: number;
		cacheWriteTokens?: number;
		costUSD?: number;
	};
	/** 本轮内合并到同一条助手消息的多步上游调用明细（供工作簇缓存弹窗展示） */
	stepUsages?: Array<{
		label: string;
		source?: "bili";
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	}>;
	summary?: string;
	model?: string;
	provider?: string;
	usageCost?: number;
	stopReason?: string;
	errorMessage?: string;
	/**
	 * 模型错误的分类结果（判据只由 `server/model-error.ts` 的 `classifyModelError` 产出，
	 * 见 issue #978）。`errorMessage` 保持原文不动，UI 优先显示 `errorInfo.summary`，
	 * 原文放在「查看原始响应」里；`retries` 是本轮收尾时固定下来的自动重试次数。
	 */
	errorInfo?: ModelErrorReport;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	customType?: string;
	/** 客户端本次 prompt 的回合追踪 ID（用于乐观回显精确对账与稳定 React key，不持久化） */
	clientTurnId?: string;
	/** 客户端同批附件在本次 prompt 中的顺序索引（与 clientTurnId 配套使用，不持久化） */
	clientAttachmentIndex?: number;
	details?: unknown;
	tokensBefore?: number;
}

export interface UiModelInfo {
	id: string;
	name: string;
	provider: string;
	vision: boolean;
}

export type ServiceSupervisor = "launchd" | "systemd" | "windows-watchdog";

export interface UiServiceInfo {
	name: string;
	supervisor: ServiceSupervisor;
}

/**
 * 内核（唯一的 pi-web-ui 服务进程）的安装形态。客户端据此判断"我连的这份是哪来的、
 * 关掉桌面壳之后还在不在"，推导只在 `server/kernel-identity.ts`（见 docs/architecture-kernel.md）。
 */

export type KernelInstallKind = "global-npm" | "packaged" | "source";

/**
 * `/api/health` 携带的公开快照。刻意不含 pid / 数据目录 / node 路径：
 * health 是免鉴权端点（page-picker 扩展靠它探测身份），公网绑定场景不该泄露本机路径。
 */

export interface KernelPublicInfo {
	mode: "service" | "standalone";
	supervisor: ServiceSupervisor | null;
	serviceName: string | null;
	version: string;
	installKind: KernelInstallKind;
	startedAt: number;
	uptimeMs: number;
	/** 内核自己的协议版本（`server/protocol-version.ts`）：壳与之不等时提示升级对应一侧。 */
	protocol: number;
	/** 内核要求的最低壳能力版本：高过客户端自己的 SHELL_CAPABILITY_VERSION 就先更新壳。 */
	minShell: number;
	/** `disabled` = 显式关掉了数据目录单实例锁（PI_WEB_ALLOW_MULTI_INSTANCE=1）。 */
	lock: "held" | "disabled";
}

export interface UiHostMetrics {
	cpuPercent: number | null;
	memoryPercent: number;
}

export interface AgentEngineCapabilities {
	remoteSsh: boolean;
	sandboxes: boolean;
	workspaceRoots: boolean;

	conversationRef: boolean;
	pageRef: boolean;
	presentFiles: boolean;

	planMode: boolean;
	delegateMode: boolean;
	subagents: boolean;

	toolPromptOverride: boolean;
	lazyTools: boolean;
	softCap: boolean;

	/** 后台任务面板：「全部关闭」是否覆盖本引擎任务（缺省 true）。 */
	bgTaskStopAll?: boolean;
	/** 后台任务面板：「自动清理」是否适用本引擎（缺省 true）。 */
	bgTaskAutoCleanup?: boolean;
	/** 工具卡「停止」按钮：是否支持像 pi 那样原生中止单条 bash 命令并继续对话（缺省 true）。 */
	stopBash?: boolean;

	treeFork: boolean;
	messageEdit: boolean;
	steer?: boolean;
	ephemeralChat?: boolean;
}

export type EngineId =
	import("../engine-catalog.js").BuiltinEngineId | "agy" | "agy-acp" | "agy-quick" | "agy-q" | "cursor-acp";

export interface EngineStatus {
	id: string;
	installed: boolean;
	packageName?: string;
	version?: string;
	installedVersion?: string;
	pendingRestart?: boolean;
	latestVersion?: string | null;
	hasUpdate?: boolean;
	updating?: boolean;
	uninstalling?: boolean;
}

export interface UiTurnDiffFile {
	path: string;
	displayPath: string;
	relPath?: string;
	status: "modified" | "added" | "deleted";
	additions: number;
	deletions: number;
	patch: string;
	/** 快照中已省略 patch 正文，展开审查抽屉时通过 `get_turn_diff` 按需拉取。 */
	patchOmitted?: boolean;
	truncated?: boolean;
	isGit?: boolean;
	existedBefore?: boolean;
	backupPath?: string;
	reverted?: boolean;
}

export interface UiTurnDiff {
	turnId: string;
	userMessageId?: string;
	/** 展示锚点用户消息 ID（中途插话时更新为最新插话消息，使统计卡跟随到本轮末尾） */
	anchorUserMessageId?: string;
	userPreview?: string;
	createdAt: number;
	gitRoot?: string;
	preTreeHash?: string;
	files: UiTurnDiffFile[];
}

export interface UiState {
	nativeCli?: NativeCliConversation;
	sharedConversation?: { owner: string; conversationId: string; readOnly?: boolean } | null;
	/** 当前附着会话的来源（user / subagent / delegate / scheduler / bot）；缺省按 user 兼容。 */
	origin?: ConversationOrigin;
	/** 当前客户端对本会话是否只读（ro 附着为 true）；由 Room 附着模式推导。 */
	readOnly?: boolean;
	/** 当前视图附着序号（单调递增）：前端据此丢弃旧视图在途帧，服务端在快照/增量中回传。 */
	viewSeq?: number;
	/** 当前同屏订阅该会话的客户端数量（用于顶栏提示“当前有 N 个设备同屏”）。 */
	subscriberCount?: number;
	/** 最近一轮发起请求的真实 Web 客户端 ID；缺省表示无归属来源（定时任务 / CLI 原生等）。 */
	lastTurnClientId?: string;
	clientId: string;
	cwd: string;
	sessionId: string;
	sessionFile?: string;
	engineCapabilities?: AgentEngineCapabilities;
	workspaceRoots?: string[];
	homeDir?: string;
	desktopDir?: string;
	conversationId: string;
	isEphemeral?: boolean;
	sandbox?: SandboxInfo | null;
	worktree?: WorktreeInfo | null;
	rev: number;
	messages: UiMessage[];
	historyStart?: number;
	historyTotal?: number;
	historyGeneration?: string;
	streamingMessage: UiMessage | null;
	isStreaming: boolean;
	/** 外部原生会话（如 agy-*）当前仍在后台执行中：用于驱动工作区折叠小窗自动展开，不影响输入/停止态 */
	externalWorking?: boolean;
	completionPending?: boolean;
	turnTiming?: {
		startedAt: number;
		finishedAt?: number;
		firstTokenAt?: number;
		ttftMs?: number;
		activeGenMs?: number;
		genDurationMs?: number;
		outputTokens?: number;
		tokensPerSec?: number;
		inToolWait?: boolean;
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
	} | null;
	turnDiffs?: UiTurnDiff[];
	model: UiModelInfo | null;
	thinkingLevel: string;
	agentPreset?: { id: string; name: string; locked: boolean } | null;
	/** 当前会话绑定的 Bot（私聊）：UI 据此显示身份并去掉房间语义。 */
	bot?: { id: string; name: string } | null;
	permission?: string | null;
	availableThinkingLevels: string[];
	queue: {
		steering: string[];
		followUp: string[];
		entries?: {
			steering: QueuedPromptItem[];
			followUp: QueuedPromptItem[];
		};
	};
	errorMessage?: string;
	retry?: {
		attempt: number;
		maxAttempts: number;
		delayMs: number;
		errorMessage: string;
	} | null;
	compaction?: {
		reason: string;
		startedAt: number;
	} | null;
	pendingQuestion?: UiPendingQuestion | null;
	actionSuggestions?: UiActionSuggestion[] | null;
	pendingApproval?: UiToolApproval | null;
	pendingApprovals?: UiToolApproval[];
	subagentHandoffs?: Array<{ fromRunId: string; toRunId: string; timestamp: number }>;
	plan?: PlanState | null;
	planMode?: boolean;
	delegateMode?: boolean;
	delegateConvId?: string | null;
	draft?: { text: string; ts: number } | null;
	tools: string[];
	version: number;
	piConfigured: boolean;
	piAgentInstalled: boolean;
	stats: {
		totalMessages: number;
		tokens: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			total: number;
		};
		cost: number;
		costBreakdown?: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
		} | null;
		contextUsage: {
			tokens: number | null;
			contextWindow: number;
			percent: number | null;
			estimated?: boolean;
			softCap?: number | null;
			categories?: ContextCategoryUsage[];
		};
	};
}

export interface CommandDef {
	name: string;
	command: string;
	cwd?: string;
}

export type NativeCliPreset = import("../engine-catalog.js").NativeCliEngineId | "custom";

export interface NativeCliDiscoveryResult {
	target: "local" | "ssh";
	cwd: string;
	clis: Array<{ preset: NativeCliPreset; available: boolean; executable?: string; error?: string }>;
	persistence?: { available: boolean; error?: string };
}

export interface NativeCliStatus {
	phase:
		"starting" | "running" | "working" | "waiting_input" | "waiting_approval" | "disconnected" | "exited" | "error";
	updatedAt: number;
	lastActivityAt?: number;
	activity?: "working" | "idle" | "waiting_input" | "waiting_approval";
	sessionId?: string;
	resumable?: boolean;
	persistent?: boolean;
	nativeEvents?: boolean;
	exitCode?: number | null;
	error?: string;
}

export interface NativeCliConversation {
	config: NativeCliConfig;
	terminalId: string;
	status?: NativeCliStatus;
}

export interface NativeCliConfig {
	preset: NativeCliPreset;
	executable?: string;
	args?: string[];
	keepAlive?: boolean;
	model?: { provider: string; id: string };
}

export interface TerminalInfo {
	id: string;
	title: string;
	cwd: string;
	cols: number;
	rows: number;
	running: boolean;
	exitCode: number | null;
	command?: CommandDef;
	nativeCli?: NativeCliConfig;
	agentBash?: boolean;
	ownerKind?: "client" | "conversation";
}

export interface SlashCommandInfo {
	name: string;
	description?: string;
	descriptionEn?: string;
	argumentHint?: string;
	argumentHintEn?: string;
	source: "builtin" | "extension" | "prompt" | "skill" | "plugin";
}

export interface TextQuote {
	text: string;
	messageId: string;
	role: string;
	sessionId?: string;
}

/** 随消息上传的内联材料（base64）：**只在线上瞬态存在**，服务端落盘后规格里只留路径。 */

export interface MaterialBlob {
	name?: string;
	mimeType?: string;
	/** base64 */
	data: string;
}

export interface PromptAttachment {
	path: string;
	mode?: "inline" | "reference" | "lines" | "page" | "conversation" | "quote" | "canvas" | "terminal";
	quote?: TextQuote;
	/**
	 * `mode: "terminal"`：被引用的终端标签 id（`path` 留空，不是文件路径）。
	 * 服务端按 id 现场解析出标题 / cwd / 命令 / 输出，不把终端当成一条静态文本。
	 */
	terminalId?: string;
	conversationId?: string;
	sessionPath?: string;
	lines?: { start: number; end: number };
	imageData?: string;
	fileData?: string;
	uploadPath?: string;
	mimeType?: string;
	name?: string;
	size?: number;
}

export interface QueuedPromptItem {
	id: string;
	text: string;
	attachments?: PromptAttachment[];
	createdAt?: number;
	/** true 表示已提交到底层引擎（如 agy SendUserCascadeMessage），前端不再允许撤回/删除 */
	committed?: boolean;
}

export interface SandboxInfo {
	id: string;
	name: string;
	path: string;
	sourcePath?: string;
	ephemeral: boolean;
	createdAt: number;
}

export interface LinkedWorktreeEntry {
	path: string;
	branch?: string;
	isCurrent?: boolean;
	isMain?: boolean;
	isDirty?: boolean;
	uncommittedCount?: number;
	aheadCount?: number;
}

export interface WorktreeInfo {
	isLinkedWorktree: boolean;
	currentPath: string;
	branch?: string;
	mainPath: string;
	mainBranch?: string;
	linkedWorktrees: LinkedWorktreeEntry[];
}
