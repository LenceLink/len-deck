/** 工作区协议域：会话检索、沙盒与工作树、调度器、文件树/SCM、设备执行设置与文件传输。 */
import type { EngineId, NativeCliConfig, SandboxInfo } from "./base.js";

export interface SessionSubagentSummary {
	id: string;
	title: string;
	modified: number;
	agentPreset?: string;
	error?: string;
}

export interface SessionSummary {
	engine?: EngineId;
	nativeCli?: NativeCliConfig;
	path: string;
	sessionId?: string;
	cwd?: string;
	name?: string;
	displayName?: string;
	firstMessage: string;
	messageCount: number;
	modified: number;
	source?: "web" | "tui";
	pinned?: boolean;
	unread?: boolean;
	parentSessionPath?: string;
	/** 仅在非当前项目历史列表按需附带：归属该父会话的子代理摘要（不计入 sessions 分页与 total） */
	subagents?: SessionSubagentSummary[];
}

export interface MessageAnchor {
	role: string;
	timestamp: number;
}

export interface SessionSearchResult extends SessionSummary {
	anchors: MessageAnchor[];
}

export interface SandboxDiffView {
	requestId?: string;
	expectedRevision?: string;
	sandboxId: string;
	path: string;
	sourcePath?: string;
	added: string[];
	modified: string[];
	deleted: string[];
	unchangedCount: number;
	error?: string;
}

export interface ProjectSummary {
	path: string;
	lastUsed: number;
	sandbox?: SandboxInfo;
}

export interface BgServer {
	port?: number;
	pid?: number;
	taskId?: string;
	plugin?: string;
	since: number;
	name?: string;
	command?: string;
	status?: string;
	keep?: boolean;
	/** 行来源：port（监听端口的进程）/ plugin（插件常驻任务）/ job（bash background 的后台任务） */
	kind?: "port" | "plugin" | "job";
	/** job 行：发起归属（对话 id），多对话并行时用来区分是谁起的 */
	origin?: string;
	/** job 行：发起归属对话标题，便于面板展示 */
	originTitle?: string;
	/** job 行：发起归属工作目录，便于跨目录一键跳转 */
	originCwd?: string;
	/** job 行：发起归属引擎（同族引擎聚合展示时区分来源与跨引擎跳转） */
	originEngine?: EngineId;
	/** job 行：日志文件路径（面板上可直接复制去 read） */
	logPath?: string;
}

export interface SchedulerRunInfo {
	target?: "conversation" | "canvas";
	graphId?: string;
	runId?: string;
	at: number;
	ok: boolean;
	durationMs: number;
	conversationId?: string;
	/** 本次运行落盘的会话文件：持有方没了（服务重启/对话被回收）也能按文件打开历史 */
	sessionFile?: string;
	error?: string;
	manual?: boolean;
}

export interface SchedulerTaskInput {
	target?: "conversation" | "canvas";
	graphId?: string;
	id?: string;
	name?: string;
	description?: string;
	cwd?: string;
	kind?: "cron" | "interval";
	spec?: string | number;
	prompt?: string;
	/** 任务材料指针（工作区相对路径），每次执行时归一 + 清单化 */
	materials?: string[];
	enabled?: boolean;
	model?: string;
	thinkingLevel?: string;
	catchUp?: "skip" | "once";
	conversationId?: string;
	sessionFile?: string;
	oneShot?: boolean;
}

export interface SchedulerTaskView {
	target?: "conversation" | "canvas";
	graphId?: string;
	id: string;
	name: string;
	description: string;
	cwd: string;
	kind: "cron" | "interval";
	spec: string;
	prompt: string;
	materials?: string[];
	enabled: boolean;
	model: string;
	thinkingLevel: string;
	catchUp: "skip" | "once";
	conversationId: string;
	sessionFile: string;
	oneShot: boolean;
	createdAt: number;
	updatedAt: number;
	nextFire: number | null;
	lastRun: SchedulerRunInfo | null;
	history: SchedulerRunInfo[];
	running: boolean;
}

export interface FileSearchResult {
	path: string;
	name: string;
	type: "file" | "dir";
}

export interface FileEntry {
	name: string;
	path: string;
	type: "file" | "dir";
	kind?: "image" | "video" | "audio" | "text" | "none";
}

export interface PptxSlideImagePayload {
	media: string;
	name?: string;
	descr?: string;
}

export interface PptxSlidePayload {
	index: number;
	title: string;
	subtitle?: string;
	paragraphs: string[];
	tables?: string[][][];
	images?: PptxSlideImagePayload[];
	notes?: string;
	bg?: string;
}

export interface ScmFileEntry {
	path: string;
	x: string;
	y: string;
}

export interface ScmBranchEntry {
	name: string;
	current: boolean;
	remote?: string | boolean;
}

export interface ScmCommitEntry {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	subject: string;
	decorations: string;
	graph: string;
}

export interface DeviceExecutionSettings {
	maxActiveTasks: number;
	maxWaitingTasks: number;
	starvationThresholdMs: number;
	maxSkipsBeforeStarvation: number;
	maxDispatchDepth: number;
	maxDispatchBudget: number;
	allowBotMentions: boolean;
	groupContextBytes: number;
	groupRetentionLimit: number;
	fileSyncMaxBytes: number;
	fileSyncMaxFiles: number;
	fileSyncStagedBytes: number;
	resourceLockDefaultTtlMs: number;
	blackboardMaxBytes: number;
	taskReportExcerptBytes?: number;
	maxResourceLocksPerTask?: number;
	botMentionBudgetPerTurn?: number;
}

export type DeviceTaskBlockReason =
	| "none"
	| "max_concurrency_reached"
	| "bot_busy"
	| "workspace_conflict"
	| "workspace_blocked"
	| "room_fairness_yield"
	| "resource_locked"
	| "dependency"
	| "dependency_waiting";

export type DeviceBlockedTaskReason = "unconfirmed_stop" | "workspace_blocked";

export interface DeviceWaitingTaskSnapshot {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	queuedAt: number;
	queuePosition: number;
	blockReason: DeviceTaskBlockReason;
	blockReasonDetail: string;
	cancelable: boolean;
}

export interface DeviceRunningTaskSnapshot {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	startedAt: number;
}

export interface DeviceBlockedTaskSnapshot {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	reason: DeviceBlockedTaskReason;
}

export interface DeviceTaskSchedulerSnapshot {
	settings: DeviceExecutionSettings;
	activeCount: number;
	waitingCount: number;
	blockedCount: number;
	running: DeviceRunningTaskSnapshot[];
	waiting: DeviceWaitingTaskSnapshot[];
	blocked: DeviceBlockedTaskSnapshot[];
}

export interface DeviceFileTransferProgress {
	transferId: string;
	roomId: string;
	sourceBotId: string;
	targetBotId: string;
	status: "staging" | "staged" | "applied" | "cancelled" | "failed";
	totalBytes: number;
	transferredBytes: number;
	totalFiles: number;
	completedFiles: number;
	totalChunks: number;
	receivedChunks: number[];
	percent: number;
	error?: string;
}

export interface DeviceFileTransferPreviewItem {
	path: string;
	size: number;
	sha256: string;
	baseline: string | null;
	status: "create" | "identical" | "conflict";
}
