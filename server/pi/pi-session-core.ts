/**
 * Pi 引擎 Layer 1：强类型核心状态袋（PiSessionCore）。
 *
 * 设计目标：
 * 1. 消除 `REFS_*` 字符串反射组装，所有核心只读状态字段与公共回调享受 TypeScript 编译期强类型检查；
 * 2. 通过 getter 实时穿透读取宿主实例可变属性（cwd/activeId/roots/disposed 等），绝不缓存陈旧字段；
 * 3. 与 `getOrCreatePiDeps` 配合按宿主实例 WeakMap 惰性缓存，100% 兼容 `fakeClientSession()` 与 `Object.create(ClientSession.prototype)`；
 * 4. 业务协作者的 `*Deps` 接口直接 `extends PiSessionCore`，通过 `extendPiSessionCore` 叠加域特有回调，无需修改业务体内 `deps.xxx` 调用方式。
 */
import type { ClientStateStore } from "../client-state.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import type { WorkspaceFilesHost } from "../domains/session-core/index.js";
import type { GoalService } from "../goal-service.js";
import type { ServerLang } from "../i18n.js";
import type { MarkerService } from "../marker-service.js";
import type { PlanManager } from "../plan-manager.js";
import type { ServerMessage, WorktreeInfo } from "../protocol.js";
import type { SandboxManager } from "../sandbox-service.js";
import type { SettingsService } from "../settings-service.js";
import type { SubagentHandoffRecord } from "../subagent-handoff.js";
import type { WebUIContext } from "../webui-context.js";
import type { PiHousekeeper } from "./pi-housekeeper.js";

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

	// ── 核心可变状态读写操作 ──
	getActiveId: () => string;
	setActiveId: (id: string) => void;
	getCwd: () => string;
	setCwd: (cwd: string) => void;
	setRoots: (roots: string[]) => void;
	getConv: () => Conversation;
	getLang: () => ServerLang;

	// ── 公共消息发射与状态刷新操作 ──
	emit: (msg: ServerMessage) => void;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	flushSnapshot: (forceFull?: boolean) => void;
	emitConversations: () => void;
	pushTerminals: () => void;
	pushSlashCommands: () => void;
	pushSettings: () => void;
	notifyConversationChanged: () => void;

	// ── 跨协作者高频复用的会话生命周期操作 ──
	isTranscriptStaleForConv: (conv: Conversation, targetPath: string) => boolean;
	isConversationBusyForReload: (conv: Conversation) => boolean;
	removeConversation: (id: string, runtimeDisposed?: boolean) => void;
	displaceActive: () => Conversation | null;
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
	displaceActive(): Conversation | null;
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
		emit: (msg) => host.emit(msg),
		emitNotice: (level, text, textEn) => host.emitNotice(level, text, textEn),
		flushSnapshot: (forceFull) => host.flushSnapshot(forceFull),
		emitConversations: () => host.emitConversations(),
		pushTerminals: () => host.pushTerminals(),
		pushSlashCommands: () => {
			void host.pushSlashCommands();
		},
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
