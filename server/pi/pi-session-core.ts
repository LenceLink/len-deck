/**
 * Pi 引擎 Layer 1：强类型核心状态袋（PiSessionCore）。
 *
 * 设计目标：
 * 1. 消除 `REFS_*` 字符串反射组装，所有核心只读状态字段与公共回调享受 TypeScript 编译期强类型检查；
 * 2. 通过 getter 实时穿透读取宿主实例可变属性（cwd/activeId/roots/disposed 等），绝不缓存陈旧字段；
 * 3. 与 `getOrCreatePiDeps` 配合按宿主实例 WeakMap 惰性缓存，100% 兼容 `fakeClientSession()` 与 `Object.create(ClientSession.prototype)`；
 * 4. 业务协作者的 `*Deps` 接口直接 `extends PiSessionCore`，通过 `extendPiSessionCore` 叠加域特有回调，无需修改业务体内 `deps.xxx` 调用方式。
 */
import type { ApprovalAuditLogger } from "../approval-audit.js";
import type { PageCallRequest, PageCallResult } from "../browser-page-tool.js";
import type { ClientStateStore } from "../client-state.js";
import type { ComposerDraftsStore } from "../composer-drafts.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import type { TurnDiffCaptureState } from "../domains/turn-diff.js";
import type { WorkspaceFilesHost } from "../domains/session-core/index.js";
import type { GoalService, RoleWaitOutcome } from "../goal-service.js";
import type { ServerLang } from "../i18n.js";
import type { MarkerService } from "../marker-service.js";
import type { McpBridge } from "../mcp-bridge.js";
import type { ModelAdminService } from "../model-admin.js";
import type { PendingQuestion } from "../pending-question.js";
import type { PhoneCallResult } from "../phone-tool.js";
import type { PlanManager } from "../plan-manager.js";
import type { ServerMessage, WorktreeInfo } from "../protocol.js";
import type { SandboxManager } from "../sandbox-service.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import type { SettingsService } from "../settings-service.js";
import type { SlashCommandsService } from "../slash-commands.js";
import type { SubagentSpawnBudget } from "../subagent-budget.js";
import type { SubagentHandoffRecord } from "../subagent-handoff.js";
import type { SubagentLedger } from "../subagent-ledger.js";
import type { SubagentSettleRegistry } from "../subagent-settle.js";
import type { SubagentTemplatesStore } from "../subagent-templates.js";
import type { TerminalManager } from "../terminals.js";
import type { WebUIContext } from "../webui-context.js";
import type { PiHousekeeper } from "./pi-housekeeper.js";

/** 挂起页面调用条目（Layer 1 结构类型，供交互桥与过户协作者共用） */
export interface PiPendingPageCallEntry {
	resolve: (r: PageCallResult) => void;
	timer: ReturnType<typeof setTimeout>;
	conversationId?: string;
	req: PageCallRequest;
	timeoutMs: number;
}

/** 挂起手机操控条目（Layer 1 结构类型） */
export interface PiPendingPhoneCallEntry {
	resolve: (r: PhoneCallResult) => void;
	timer: ReturnType<typeof setTimeout>;
	conversationId?: string;
	timeoutMs: number;
}

/** 单轮文件变更捕获条目（Layer 1 结构类型，供事件协作者共用） */
export interface PiTurnDiffCaptureEntry {
	capture: TurnDiffCaptureState;
	userMessageId?: string;
	userPreview?: string;
}

/** Pi 协作者共享的核心状态与公共操作视图（Layer 1，零反向依赖） */
export interface PiSessionCore {
	// ── 只读核心状态（getter 实时读取宿主属性） ──
	readonly agentDir: string;
	readonly convs: Map<string, Conversation>;
	readonly activeId: string;
	readonly cwd: string;
	readonly roots: string[];
	readonly clientId: string;
	readonly disposed: boolean;
	readonly sandboxes: SandboxManager;
	readonly worktreeInfo: WorktreeInfo | null;
	readonly markerSvc: MarkerService;
	readonly planManager: PlanManager;
	readonly settingsSvc: SettingsService;
	readonly subagentHandoffs: SubagentHandoffRecord[];
	readonly piHousekeeper: PiHousekeeper;
	readonly stateStore: ClientStateStore;
	readonly webUi: WebUIContext;
	readonly files: WorkspaceFilesHost;
	readonly goalSvc: GoalService;
	readonly openingSessions: Map<string, Promise<string | undefined>>;
	readonly botExecution?: BotExecutionCapability;
	// ── 跨协作者共享的域状态（全部由 getter 实时透传宿主属性） ──
	readonly pendingNativeCliConversations: Map<string, Conversation>;
	readonly pendingCliManagers: Set<TerminalManager>;
	readonly subagentSpawnBudget: SubagentSpawnBudget;
	readonly subagentLedger: SubagentLedger;
	readonly subagentTemplates: SubagentTemplatesStore;
	readonly pendingNotices: ServerMessage[];
	readonly subagentSettle: SubagentSettleRegistry;
	readonly subagentNoticeTimers: Map<string, { timer: ReturnType<typeof setTimeout>; subagents: Set<Conversation> }>;
	readonly pendingBotChat: Map<string, BotExecutionCapability>;
	readonly botMcpByConversation: Map<string, McpBridge>;
	readonly bg: { snapshotBefore(): void; trackAfterBash(): Promise<unknown> };
	readonly turnDiffCaptures: Map<string, PiTurnDiffCaptureEntry>;
	readonly conversationSettingsTargets: WeakMap<
		Conversation,
		{ isStreaming: () => boolean; reloadSession: () => Promise<void> }
	>;
	readonly pendingQuestions: Map<string, PendingQuestion>;
	readonly pendingPageCalls: Map<string, PiPendingPageCallEntry>;
	readonly pendingPhoneCalls: Map<string, PiPendingPhoneCallEntry>;
	readonly auditLogger: ApprovalAuditLogger;
	readonly drafts: ComposerDraftsStore;
	readonly slash: SlashCommandsService;
	readonly pluginModelKeys: Map<string, string> | undefined;
	readonly turnEndWaiters: Map<string, Set<(o: RoleWaitOutcome) => void>>;
	readonly schedulerStore: SchedulerStore | undefined;
	readonly modelAdmin: ModelAdminService;

	// ── 核心可变状态读写操作 ──
	getActiveId: () => string;
	setActiveId: (id: string) => void;
	getCwd: () => string;
	setCwd: (cwd: string) => void;
	setRoots: (roots: string[]) => void;
	getConv: () => Conversation;
	getLang: () => ServerLang;
	isDisposed: () => boolean;
	getClientId: () => string;
	getSettings: () => SettingsService["current"];

	// ── 公共消息发射与状态刷新操作 ──
	emit: (msg: ServerMessage) => void;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	flushSnapshot: (forceFull?: boolean) => void;
	emitConversations: () => void;
	pushTerminals: () => void;
	pushSlashCommands: () => void | Promise<void>;
	pushSettings: () => void;
	notifyConversationChanged: () => void;

	// ── 跨协作者高频复用的会话生命周期操作 ──
	isTranscriptStaleForConv: (conv: Conversation, targetPath: string) => boolean;
	isConversationBusyForReload: (conv: Conversation) => boolean;
	removeConversation: (id: string, runtimeDisposed?: boolean) => void;
	displaceActive: () => Conversation | null | undefined;
	refreshTranscriptSig: (conv: Conversation) => void;
	restoreProjectProviderKeysForCwd: (cwd: string) => Promise<void>;
	restoreProjectModelForCwd: (cwd: string) => Promise<void>;
	applyCwdSideEffects: (abs: string) => void;
}

/** 构造 PiSessionCore 所需的强类型宿主视图（通常由 ClientSession 提供） */
export interface PiSessionCoreHost {
	readonly agentDir: string;
	readonly convs: Map<string, Conversation>;
	activeId: string;
	cwd: string;
	roots: string[];
	readonly clientId: string;
	readonly disposed: boolean;
	readonly sandboxes: SandboxManager;
	readonly worktreeInfo: WorktreeInfo | null;
	readonly markerSvc: MarkerService;
	readonly planManager: PlanManager;
	readonly settingsSvc: SettingsService;
	readonly subagentHandoffs: SubagentHandoffRecord[];
	readonly piHousekeeper: PiHousekeeper;
	readonly stateStore: ClientStateStore;
	readonly webUi: WebUIContext;
	readonly filesHost: WorkspaceFilesHost;
	readonly goalSvc: GoalService;
	readonly openingSessions: Map<string, Promise<string | undefined>>;
	readonly botExecution?: BotExecutionCapability;
	// 新增共享状态保持可选：兼容只覆盖既有字段的测试假体宿主
	readonly pendingNativeCliConversations?: Map<string, Conversation>;
	readonly pendingCliManagers?: Set<TerminalManager>;
	readonly subagentSpawnBudget?: SubagentSpawnBudget;
	readonly subagentLedger?: SubagentLedger;
	readonly subagentTemplates?: SubagentTemplatesStore;
	readonly pendingNotices?: ServerMessage[];
	readonly subagentSettle?: SubagentSettleRegistry;
	readonly subagentNoticeTimers?: Map<string, { timer: ReturnType<typeof setTimeout>; subagents: Set<Conversation> }>;
	readonly pendingBotChat?: Map<string, BotExecutionCapability>;
	readonly botMcpByConversation?: Map<string, McpBridge>;
	readonly bg?: { snapshotBefore(): void; trackAfterBash(): Promise<unknown> };
	readonly turnDiffCaptures?: Map<string, PiTurnDiffCaptureEntry>;
	readonly conversationSettingsTargets?: WeakMap<
		Conversation,
		{ isStreaming: () => boolean; reloadSession: () => Promise<void> }
	>;
	readonly pendingQuestions?: Map<string, PendingQuestion>;
	readonly pendingPageCalls?: Map<string, PiPendingPageCallEntry>;
	readonly pendingPhoneCalls?: Map<string, PiPendingPhoneCallEntry>;
	readonly auditLogger?: ApprovalAuditLogger;
	readonly drafts?: ComposerDraftsStore;
	readonly slash?: SlashCommandsService;
	readonly pluginModelKeys?: Map<string, string>;
	readonly turnEndWaiters?: Map<string, Set<(o: RoleWaitOutcome) => void>>;
	readonly schedulerStore?: SchedulerStore;
	readonly modelAdmin?: ModelAdminService;
	readonly conv: Conversation;
	getLang(): ServerLang;
	emit(msg: ServerMessage): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	flushSnapshot(forceFull?: boolean): void;
	emitConversations(): void;
	pushTerminals(): void;
	pushSlashCommands(): void | Promise<void>;
	pushSettings(): void;
	notifyConversationChanged(): void;
	isTranscriptStaleForConv(conv: Conversation, targetPath: string): boolean;
	isConversationBusyForReload(conv: Conversation): boolean;
	removeConversation(id: string, runtimeDisposed?: boolean): void;
	displaceActive(): Conversation | null | undefined;
	refreshTranscriptSig(conv: Conversation): void;
	restoreProjectProviderKeysForCwd(cwd: string): Promise<void>;
	restoreProjectModelForCwd(cwd: string): Promise<void>;
	applyCwdSideEffects(abs: string): void;
}

/**
 * 基于强类型宿主视图创建 PiSessionCore。
 * 所有可变状态属性全部以 getter 透传，避免缓存陈旧值；所有操作方法委托给宿主实时查找。
 */
export function createPiSessionCore(host: PiSessionCoreHost): PiSessionCore {
	return {
		get agentDir() {
			return host.agentDir;
		},
		get convs() {
			return host.convs;
		},
		get activeId() {
			return host.activeId;
		},
		get cwd() {
			return host.cwd;
		},
		get roots() {
			return host.roots;
		},
		get clientId() {
			return host.clientId;
		},
		get disposed() {
			return host.disposed;
		},
		get sandboxes() {
			return host.sandboxes;
		},
		get worktreeInfo() {
			return host.worktreeInfo;
		},
		get markerSvc() {
			return host.markerSvc;
		},
		get planManager() {
			return host.planManager;
		},
		get settingsSvc() {
			return host.settingsSvc;
		},
		get subagentHandoffs() {
			return host.subagentHandoffs;
		},
		get piHousekeeper() {
			return host.piHousekeeper;
		},
		get stateStore() {
			return host.stateStore;
		},
		get webUi() {
			return host.webUi;
		},
		get files() {
			return host.filesHost;
		},
		get goalSvc() {
			return host.goalSvc;
		},
		get openingSessions() {
			return host.openingSessions;
		},
		get botExecution() {
			return host.botExecution;
		},
		get pendingNativeCliConversations() {
			return host.pendingNativeCliConversations!;
		},
		get pendingCliManagers() {
			return host.pendingCliManagers!;
		},
		get subagentSpawnBudget() {
			return host.subagentSpawnBudget!;
		},
		get subagentLedger() {
			return host.subagentLedger!;
		},
		get subagentTemplates() {
			return host.subagentTemplates!;
		},
		get pendingNotices() {
			return host.pendingNotices!;
		},
		get subagentSettle() {
			return host.subagentSettle!;
		},
		get subagentNoticeTimers() {
			return host.subagentNoticeTimers!;
		},
		get pendingBotChat() {
			return host.pendingBotChat!;
		},
		get botMcpByConversation() {
			return host.botMcpByConversation!;
		},
		get bg() {
			return host.bg!;
		},
		get turnDiffCaptures() {
			return host.turnDiffCaptures!;
		},
		get conversationSettingsTargets() {
			return host.conversationSettingsTargets!;
		},
		get pendingQuestions() {
			return host.pendingQuestions!;
		},
		get pendingPageCalls() {
			return host.pendingPageCalls!;
		},
		get pendingPhoneCalls() {
			return host.pendingPhoneCalls!;
		},
		get auditLogger() {
			return host.auditLogger!;
		},
		get drafts() {
			return host.drafts!;
		},
		get slash() {
			return host.slash!;
		},
		get pluginModelKeys() {
			return host.pluginModelKeys;
		},
		get turnEndWaiters() {
			return host.turnEndWaiters!;
		},
		get schedulerStore() {
			return host.schedulerStore;
		},
		get modelAdmin() {
			return host.modelAdmin!;
		},
		getActiveId: () => host.activeId,
		setActiveId: (id) => {
			host.activeId = id;
		},
		getCwd: () => host.cwd,
		setCwd: (cwd) => {
			host.cwd = cwd;
		},
		setRoots: (roots) => {
			host.roots = roots;
		},
		getConv: () => host.conv,
		getLang: () => host.getLang(),
		isDisposed: () => host.disposed,
		getClientId: () => host.clientId,
		getSettings: () => host.settingsSvc.current,
		emit: (msg) => host.emit(msg),
		emitNotice: (level, text, textEn) => host.emitNotice(level, text, textEn),
		flushSnapshot: (forceFull) => host.flushSnapshot(forceFull),
		emitConversations: () => host.emitConversations(),
		pushTerminals: () => host.pushTerminals(),
		pushSlashCommands: () => host.pushSlashCommands(),
		pushSettings: () => host.pushSettings(),
		notifyConversationChanged: () => host.notifyConversationChanged(),
		isTranscriptStaleForConv: (conv, targetPath) => host.isTranscriptStaleForConv(conv, targetPath),
		isConversationBusyForReload: (conv) => host.isConversationBusyForReload(conv),
		removeConversation: (id, runtimeDisposed) => host.removeConversation(id, runtimeDisposed),
		displaceActive: () => host.displaceActive(),
		refreshTranscriptSig: (conv) => host.refreshTranscriptSig(conv),
		restoreProjectProviderKeysForCwd: (cwd) => host.restoreProjectProviderKeysForCwd(cwd),
		restoreProjectModelForCwd: (cwd) => host.restoreProjectModelForCwd(cwd),
		applyCwdSideEffects: (abs) => host.applyCwdSideEffects(abs),
	};
}

/**
 * 以 PiSessionCore 为原型构造域级 deps 对象：
 * - 继承 core 的全部强类型 getter 与公共操作（零属性拷贝、零字符串反射）；
 * - 附加域特有方法 `specific`；
 * - 可选 `dynamicGetters` 用于构造后由外部注入的回调（如 daemon 挂载的钩子），每次读取动态取值。
 */
export function extendPiSessionCore<
	TDeps extends PiSessionCore,
	TSpecific extends Record<string, unknown>,
	TDynamic extends Record<string, () => unknown> = Record<string, never>,
>(core: PiSessionCore, specific: TSpecific, dynamicGetters?: TDynamic): TDeps {
	const deps = Object.assign(Object.create(core) as Record<string, unknown>, specific);
	if (dynamicGetters) {
		for (const [key, getter] of Object.entries(dynamicGetters)) {
			Object.defineProperty(deps, key, {
				get: getter,
				enumerable: true,
				configurable: true,
			});
		}
	}
	return deps as TDeps;
}

/**
 * 按宿主实例 WeakMap 惰性缓存域级 deps 的通用原语：
 * 同一宿主重复构建返回同一对象，GC 后自动释放，兼容 Object.create(ClientSession.prototype) 假体。
 */
export function cachedPiSessionCoreDeps<T extends object>(cache: WeakMap<object, T>, host: object, build: () => T): T {
	const hit = cache.get(host);
	if (hit) return hit;
	const created = build();
	cache.set(host, created);
	return created;
}
