/**
 * 驱动会话钩子：跨引擎通用生命周期与能力位接口。
 * - 默认实现只保留跨引擎通用行为（不触碰 agy-* 适配层）；
 * - AGY 族实现位于 agy-session-hooks.ts，由 `createDriverSessionHooks(engine)` 按会话引擎分派。
 */
import type { DiscoveredSkill } from "../skill-discovery.js";
import { createAgyDriverSessionHooks } from "./agy/agy-session-hooks.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalConversation } from "./universal-types.js";
import {
	resolveDefaultSteerSettings,
	scheduleDefaultPostTurnUsageRefresh,
	scheduleGenericSessionTitleSync,
} from "./universal-turn-post-effects.js";

/** 插队（steer）设置：发送即插话开关与缓冲延迟 */
export interface SteerSettings {
	steerOnSend: boolean;
	delayMs: number;
}

/** 读取插队设置所需的最小宿主视图 */
export interface SteerSettingsHost {
	readonly clientId: string;
	readonly stateStore?: {
		getSettingsSnapshot(clientId: string): unknown;
	};
}

/** 原生镜像会话跨工作区查找所需的存储视图 */
export interface MirrorConversationStore {
	loadConversation(cwd: string, id: string): UniversalConversation | null | undefined;
	listConversationSummaries(cwd: string): unknown;
}

/** 驱动钩子所需的最小通用宿主视图（不含任何引擎专属字段） */
export interface DriverHookHost extends SteerSettingsHost {
	readonly cwd: string;
	readonly engine?: string;
	readonly driver: {
		id: string;
		hasActiveSessionStream?: (sessionId: string) => boolean;
	};
	readonly activeConvId: string;
	readonly disposed: boolean;
	readonly conversations: Map<string, UniversalConversation>;
	readonly stateStore?: {
		getSettingsSnapshot(clientId: string): unknown;
		saveSessionTitle?(cwd: string, convId: string, title: string): void;
	};
	readonly store: {
		queueWrite(cwd: string, conv: UniversalConversation): void;
		saveConversation(cwd: string, conv: UniversalConversation): void | Promise<void>;
		loadConversation?(cwd: string, convId: string): UniversalConversation | null | undefined;
		deleteConversation?(cwd: string, convId: string): Promise<void> | void;
	};
	readonly isConvStreaming: (convId: string) => boolean;
	readonly flushSnapshot: (forceFull?: boolean) => void;
	readonly refreshSessions?: (opts?: { force?: boolean }) => Promise<void> | void;
	readonly notifyPeerViewers?: (
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	) => void;
	readonly applyContextUsageUpdate?: (
		conv: UniversalConversation,
		usage: { contextTokens?: number; contextWindow?: number },
		fallbackWin?: number,
	) => void;
	readonly emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
}

/** 通用模型表条目（与各引擎 modelsMap 的值结构对齐） */
export interface DriverModelEntry {
	id: string;
	name: string;
	provider: string;
	vision: boolean;
	contextWindow?: number;
	credits?: string;
}

/** 回合收尾后的用量/bili 补刷参数 */
export interface PostTurnUsageRefreshParams {
	conv: UniversalConversation;
	convEngine: string;
	streamMsg: {
		id: string;
		stepUsages?: Array<{
			label?: string;
			source?: string;
			inputTokens?: number;
			outputTokens?: number;
			cacheReadTokens?: number;
			cacheWriteTokens?: number;
		}>;
		usage?: {
			inputTokens?: number;
			outputTokens?: number;
			cacheReadTokens?: number;
			cacheWriteTokens?: number;
			costUSD?: number;
		};
		genDurationMs?: number;
		tokensPerSec?: number;
	};
	turnCwd: string;
	turnSid: string | null | undefined;
	turnMaxStepRef: { value: number };
	turnUserMessageId?: string;
	/** 主收口阶段已执行过 reconcileTurnFinalizeStats 时为 true，异步补刷阶段跳过重复同步重算 */
	skipSyncReconcile?: boolean;
}

/** 首轮标题同步参数 */
export interface SessionTitleSyncParams {
	conv: UniversalConversation;
	turnCwd: string;
	sessionId: string;
	watchTitle?: (sessionId: string, onTitle: (title: string) => void) => () => void;
	fetchTitle?: (sessionId: string) => Promise<string | null>;
	/** 摘要长流订阅超时时间（毫秒），默认 90s，防止底层未生成标题时白名单长驻不释放 */
	watchTimeoutMs?: number;
}

/** 驱动会话钩子接口：默认引擎与 AGY 族引擎的唯一行为分叉点 */
export interface DriverSessionHooks {
	readonly engine: string;
	/** 是否支持 transcript 同步（能力位） */
	readonly supportsTranscriptSync: boolean;
	/** 是否为编码模式 transcript 同步引擎（能力位） */
	readonly supportsCodingTranscriptSync: boolean;
	supportsEngineTranscriptSync(engineId: string | undefined | null): boolean;
	supportsCodingTranscriptSyncFor(engineId: string | undefined | null): boolean;
	isMirrorConversationId(id: string): boolean;
	resolveSteerSettings(host: SteerSettingsHost): SteerSettings;
	shouldForceFollowUp(params: { queue?: boolean; steerOnSend: boolean; capabilityQueue: boolean }): boolean;
	shouldAdoptConversationEngine(convEngine: string | undefined): boolean;
	shouldWatchTranscript(driverId: string, conv: UniversalConversation | null | undefined, disposed: boolean): boolean;
	resolveRouteKey(driverId: string, modelId: string | undefined): string;
	seedDefaultModels(driverId: string, modelsMap: Map<string, DriverModelEntry>): void;
	appendDiscoveredSkills(out: DiscoveredSkill[], cwd: string, driverId: string): void;
	findMirrorConversation(
		id: string,
		currentCwd: string,
		store: MirrorConversationStore,
	): { ws: string; conv: UniversalConversation } | null;
	findMirrorWorkspacePath(id: string, store: MirrorConversationStore): string | null;
	bindNativeListeners(host: DriverHookHost, driver: BaseAgentDriver): void;
	notifyAvailability(host: {
		disposed: boolean;
		driver: { id: string };
		emitNotice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	}): void;
	/**
	 * 同步并监听会话 transcript。
	 * codingOnly=true 时仅编码模式引擎执行，用于构造期恢复会话场景。
	 */
	syncConversationTranscript(
		host: DriverHookHost,
		conv: UniversalConversation | null | undefined,
		cwd: string,
		opts?: { codingOnly?: boolean },
	): void;
	/** 回合主收口阶段同步统计结算（在 queueWrite / flushSnapshot 之前执行，即使 disposed 也需落盘） */
	reconcileTurnFinalizeStats(
		host: DriverHookHost,
		conv: UniversalConversation,
		convEngine: string,
		streamMsg: PostTurnUsageRefreshParams["streamMsg"],
	): void;
	/** 回合收尾后的异步用量/bili 补刷（各引擎实现自行判定适用范围） */
	schedulePostTurnUsageRefresh(host: DriverHookHost, params: PostTurnUsageRefreshParams): void;
	/** 新建会话首轮收尾后的自动标题同步（所有实现 watchSessionTitle / fetchSessionTitle 的驱动均生效） */
	scheduleSessionTitleSync(host: DriverHookHost, params: SessionTitleSyncParams): (() => void) | undefined;
	syncTurnWatermark(
		conv: UniversalConversation,
		turnDriver: {
			id: string;
			getProjectionMaxStepIndex?: (sessionId: string) => number;
		},
		finalText: string,
		lastStepUsage:
			{ inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined,
		turnMaxStepRef: { value: number },
	): void;
	watchTurnEnd(host: DriverHookHost, conv: UniversalConversation, turnDriverId: string, cwd: string): void;
	clearRollbackSyncSuppression(host: DriverHookHost, convId: string): void;
}

/** 默认引擎实现：不触发任何专属同步，仅保留跨引擎通用的延迟读取、队列判定与后置钩子 */
function createDefaultDriverSessionHooks(engine: string): DriverSessionHooks {
	return {
		engine,
		supportsTranscriptSync: false,
		supportsCodingTranscriptSync: false,
		supportsEngineTranscriptSync: () => false,
		supportsCodingTranscriptSyncFor: () => false,
		isMirrorConversationId: () => false,
		resolveSteerSettings: (host) => resolveDefaultSteerSettings(host),
		shouldForceFollowUp: ({ queue, capabilityQueue }) => queue === true || capabilityQueue,
		shouldAdoptConversationEngine: (convEngine) => !convEngine,
		shouldWatchTranscript: () => false,
		resolveRouteKey: () => "",
		seedDefaultModels: () => {},
		appendDiscoveredSkills: () => {},
		findMirrorConversation: () => null,
		findMirrorWorkspacePath: () => null,
		bindNativeListeners: () => {},
		notifyAvailability: () => {},
		syncConversationTranscript: () => {},
		reconcileTurnFinalizeStats: () => {},
		schedulePostTurnUsageRefresh: (host, params) => scheduleDefaultPostTurnUsageRefresh(host, params),
		scheduleSessionTitleSync: (host, params) => scheduleGenericSessionTitleSync(host, params),
		syncTurnWatermark: () => {},
		watchTurnEnd: () => {},
		clearRollbackSyncSuppression: () => {},
	};
}

/** 按会话引擎创建驱动会话钩子：AGY 族走专属实现，其余走默认实现 */
export function createDriverSessionHooks(engine: string): DriverSessionHooks {
	return createAgyDriverSessionHooks(engine) ?? createDefaultDriverSessionHooks(engine);
}
