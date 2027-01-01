/**
 * 引擎服务契约（唯一事实源）：一次运行里「谁能接客户端」与「一个会话能干什么」。
 *
 * 五个引擎（pi / dsh / claude / codex / durable）都实现 `EngineService`，
 * 每个引擎内部会话实现 `DispatchSession`。契约住在这里而不是 `index.ts`：
 * 入口是装配代码，服务模块反过来 import 它会把「入口当类型库用」，形成难以看清的循环边。
 */

import type { MobileNotificationEvent } from "./mobile-notification-events.js";
import type {
	PluginChatRequest,
	PluginConversationQuery,
	PluginConversationSnapshot,
	PluginRunEvent,
} from "./plugins.js";
import type { ToolPostRequest, ToolPreRequest } from "./plugin-tool-guard.js";
import type {
	AgentEngineCapabilities,
	BgServer,
	ClientMessage,
	CommandDef,
	NativeCliConfig,
	RoomAttachMode,
	ServerMessage,
	TerminalInfo,
	UiServiceInfo,
} from "./protocol.js";
import type {
	CollaborationSession,
	CoreSession,
	FileSession,
	GoalPlanPort,
	GoalPlanSession,
	ModelProviderSession,
	SandboxPort,
	SandboxSession,
	SettingsPluginPort,
	SettingsPluginSession,
} from "./contracts/session-slices.js";

export type {
	CollaborationSession,
	CoreSession,
	FileSession,
	GoalPlanPort,
	GoalPlanSession,
	InteractionPort,
	ModelProviderPort,
	ModelProviderSession,
	SandboxPort,
	SandboxSession,
	SettingsPluginPort,
	SettingsPluginSession,
	WorkspaceFilesPort,
} from "./contracts/session-slices.js";

export interface TerminalManagerLike {
	attach?(id: string, cols: number, rows: number): boolean;
	create(
		id: string,
		cwd: string,
		cols: number,
		rows: number,
		fallbackCwd: string,
		title?: string,
		opts?: { forceBash?: boolean; locale?: string; agentBash?: boolean; nativeCli?: NativeCliConfig },
	): void;
	createNativeCli?(...args: Parameters<TerminalManagerLike["create"]>): Promise<TerminalInfo | null>;
	getNativeCliTerminal?(id: string): TerminalInfo | undefined;
	captureNativeCliPasteTarget?(id: string):
		| {
				cwd: string;
				signal?: AbortSignal;
				paste: (data: string) => boolean;
				retainCleanup?: (cleanup: () => Promise<void>, paths?: readonly string[]) => boolean;
		  }
		| undefined;
	pasteNativeCli?(id: string, data: string): boolean;
	input(id: string, data: string): void;
	resize(id: string, cols: number, rows: number): void;
	kill(id: string): void;
	rename(id: string, title: string): void;
	runCommand(id: string, command: CommandDef, cols: number, rows: number, fallbackCwd: string): void;
}

// ===== DispatchSession 能力切片 =====

/** 终端与后台任务域端口：PTY 管理器、原生 CLI 与后台进程。 */
export interface TerminalPort {
	killBackgroundServer(port?: number, taskId?: string): Promise<boolean>;
	killAllBackgroundServers(): Promise<string[]>;
	listBgServers(): Promise<void>;
	listProjectScripts?(cwd?: string): void;
	startBgScript?(script: string, cwd?: string): void;
	restartBgJob?(taskId: string): void;
	setBackgroundKeep(port: number, keep: boolean): boolean;
	cleanBackgroundLeftovers(minutesOverride?: number): Promise<number[]>;
	newCliChat?(config: NativeCliConfig, cwd?: string, onReady?: (id: string) => void): Promise<boolean>;
	controlNativeCli?(conversationId: string, terminalId: string, action: "detach" | "reconnect" | "stop"): Promise<void>;
	getNativeCliConversation?(conversationId?: string): import("./protocol.js").NativeCliConversation | undefined;
	getTerminalManager(conversationId?: string): TerminalManagerLike | undefined;
	getUserTerminalManager?(): TerminalManagerLike | undefined;
	findTerminalManager?(
		terminalId: string,
		conversationId?: string,
		ownerKind?: "client" | "conversation",
	): TerminalManagerLike | undefined;
	getTerminalCwd(conversationId?: string): string;
}

/** 终端与后台任务能力切片：通过统一 `terminals` 端口暴露。 */
export interface TerminalSession {
	readonly terminals: TerminalPort;
}

/**
 * 会话契约：对外唯一类型入口。
 *
 * 空声明作为契约锚点，成员全部由上方能力切片组合（TypeScript 声明合并）；
 * 这样 `server/engine-service.ts` 仍是 `DispatchSession` 的唯一声明处。
 */
export interface DispatchSession {}

export interface DispatchSession
	extends
		CoreSession,
		FileSession,
		ModelProviderSession,
		SandboxSession,
		TerminalSession,
		SettingsPluginSession,
		GoalPlanSession,
		CollaborationSession {}

// ===== EngineService 能力切片 =====

/** 引擎核心能力：客户端接入、排空/状态与服务生命周期。 */
export interface CoreEngineService {
	attach(
		clientId: string,
		send: (msg: ServerMessage) => void,
		sendShared?: (msg: ServerMessage) => void,
	): Promise<DispatchSession>;
	detach(clientId: string, send: (msg: ServerMessage) => void): void;
	get(clientId: string): DispatchSession | undefined;
	disposeAll(): Promise<void>;
	recordInterruptedRuns(): void;
	/** 服务启动后在后台按原 clientId 恢复并继续该引擎之前被中断的会话 */
	resumeInterruptedInBackground?(clientId: string): Promise<void>;
	noteSocketOpen(): void;
	noteSocketClose(): void;
	isQuiesced(): boolean;
	quiesce(): void;
	unquiesce(): void;
	quiesceInfo(): { quiesced: boolean; quiescedSince?: number };
	serviceStatus(): {
		pid: number;
		version: string;
		cwd: string;
		quiesced: boolean;
		quiescedSince?: number;
		connectedClients: number;
		activeConversations: number;
		pendingMessages: number;
		service: UiServiceInfo | null;
	};
	activeConversations(): number;
	pendingMessages(): number;
	getCapabilities?(): AgentEngineCapabilities;
	setLocale(clientId: string, locale: string): Promise<void>;
	onQuit?: (() => boolean) | undefined;
	onToolEvent?:
		| ((ev: {
				phase: "start" | "end";
				toolName: string;
				conversationId: string;
				durationMs?: number;
				isError?: boolean;
		  }) => void)
		| undefined;
}

/** 共享会话能力：跨客户端查看、接管与全局交互路由。 */
export interface SharedConversationEngine {
	openSharedConversation?(
		viewerId: string,
		ownerId: string,
		convId: string,
		send: (msg: ServerMessage) => void,
		options?: { readOnly?: boolean },
	): boolean;
	tryAttachStreamingSession?(
		viewerId: string,
		sessionFile: string,
		send: (msg: ServerMessage) => void,
		sessionId?: string,
	): boolean;
	closeSharedConversation?(viewerId: string): void;
	/** 定时任务持有方那份对话的转录文件（活会话在内存里时可解析）。 */
	scheduledConversationFile?(ownerId: string, convId: string): string | undefined;
	sharedConversationTarget?(
		viewerId: string,
	): { conversationId: string; owner: DispatchSession; ownerClientId: string } | undefined;
	dispatchSharedConversationMessage?(viewerId: string, msg: ClientMessage): boolean;
	/** 全局会话模型统一附着入口（阶段 1：按 roomId / conversationId / sessionFile / sessionId 定位活跃 Room）。 */
	attachConversation?(
		viewerClientId: string,
		target: {
			conversationId?: string;
			sessionFile?: string;
			sessionId?: string;
			/** 可选的持有方 clientId：旧 `open_shared_conversation` 兼容入口按 owner + 局部会话 id 精确定位。 */
			owner?: string;
			mode?: RoomAttachMode;
			viewSeq?: number;
		},
		send: (msg: ServerMessage) => void,
	): boolean | Promise<boolean>;
	/** 切换客户端在指定 Room 上的附着权限（rw ↔ ro），并立即推送最新快照。 */
	setRoomMode?(viewerClientId: string, roomId: string, mode: RoomAttachMode): boolean;
	/** 记录客户端最近一次携带的视图附着序号（服务端在快照/增量中回传）。 */
	recordViewSeq?(viewerClientId: string, viewSeq: number | undefined): void;
	/** 为快照/增量帧注入 viewSeq / origin / readOnly / subscriberCount。 */
	decorateRoomFrame?(viewerClientId: string, msg: ServerMessage): ServerMessage;
	/** 查询该引擎当前是否存在匹配目标的活跃 Room / 会话（供跨引擎 attach_conversation 路由探测，无副作用）。 */
	hasRoom?(target: {
		conversationId?: string;
		roomId?: string;
		sessionFile?: string;
		sessionId?: string;
		cwd?: string;
	}): boolean;
	dismissConversation?(
		clientId: string,
		msg: { id: string; withFinishedSubagents?: boolean; force?: boolean; owner?: string },
	): Promise<boolean>;
	resolveSharedQuestion?(
		viewerId: string,
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean;
	resolveGlobalQuestion?(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean;
	resolveSharedToolApproval?(
		viewerId: string,
		...args: Parameters<NonNullable<GoalPlanPort["resolveToolApproval"]>>
	): boolean;
	takeOverConversation?(targetId: string, ownerId: string, convId: string): Promise<void>;
	peekElsewhereQuestion?(targetId: string, ownerId: string, convId: string): Promise<void>;
	navigateQuestion?(targetId: string, id: string): Promise<void>;
	answerElsewhereQuestion?(
		targetId: string,
		ownerId: string,
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<void>;
}

/** 插件宿主能力：插件工具/命令目录、运行事件与插件回调。 */
export interface PluginEngineService {
	applyPluginAgentTools(): void;
	onNotificationEvent?: (event: MobileNotificationEvent) => void | Promise<void>;
	refreshMcpProject?(cwd: string): void;
	mcpProjectCwds?(): string[];
	applyPluginCommandCatalog(): void;
	applyPluginMarkers?(): void;
	refreshBackgroundServers(): void;
	toolGuard?:
		| {
				pre: (
					req: ToolPreRequest,
					lang: string,
				) => Promise<{
					verdict:
						| { decision: "allow" }
						| { decision: "deny"; reason?: string; reasonEn?: string }
						| { decision: "ask"; reason?: string; reasonEn?: string };
					pluginId?: string;
				}>;
				post: (
					req: ToolPostRequest,
					lang: string,
				) => Promise<{ content?: Array<{ type: string; text?: string }>; pluginIds: string[] } | undefined>;
		  }
		| undefined;
	onRunEvent?: ((ev: PluginRunEvent) => void) | undefined;
	/** 引擎直报纯本地会话列表（含 isStreaming/completionPending），不经过 WS sink 且不含对端聚合。 */
	onEngineConversations?:
		((clientId: string, conversations: import("./protocol.js").ConversationSummary[]) => void) | undefined;
	/** 引擎内某 clientId 会话实例被销毁/驱逐时触发（用于清理该 clientId 在该引擎的运行态快照）。 */
	onEngineClientDisposed?: ((clientId: string) => void) | undefined;
	onConversationChanged?: (() => void) | undefined;
	readConversationForPlugins?: ((options?: PluginConversationQuery) => PluginConversationSnapshot | null) | undefined;
	onClientModelChanged?: ((snap: PluginConversationSnapshot) => void) | undefined;
	chatFromPlugin?:
		((pluginId: string, req: PluginChatRequest) => Promise<{ conversationId: string; clientId: string }>) | undefined;
	pluginToolsProvider?: ((cwd?: string) => unknown[]) | undefined;
	pluginCommandsProvider?: (() => unknown[]) | undefined;
	pluginBgTasksProvider?: (() => BgServer[]) | undefined;
	pluginStopBgTask?: ((taskId: string) => boolean) | undefined;
	onClientCwdChanged?: ((cwd: string, roots: string[]) => void) | undefined;
}

/**
 * 引擎服务契约：对外唯一类型入口。
 *
 * 空声明作为契约锚点，成员全部由上方能力切片组合（TypeScript 声明合并）。
 */
export interface EngineService {}

export interface EngineService extends CoreEngineService, SharedConversationEngine, PluginEngineService {}
