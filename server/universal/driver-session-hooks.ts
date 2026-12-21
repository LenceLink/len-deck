/**
 * 驱动会话钩子：收口 UniversalSession 中散落的 AGY 族专属判断与同步逻辑。
 * - 默认实现只保留跨引擎通用行为（不触碰 agy-* 适配层）；
 * - AGY 族实现（agy / agy-acp / agy-quick / agy-q）委托 agy-session-adapter / agy-session-helpers。
 * 通过 `createDriverSessionHooks(engine)` 按会话引擎创建，避免在业务方法中散落引擎硬编码分支。
 */
import { normalizeAgySteerDelaySec } from "../client-state.js";
import type { DiscoveredSkill } from "../skill-discovery.js";
import {
	bindAgyNativeDriverListeners,
	notifyAgyAvailability,
	resolveAgySteerSettings,
	scheduleAgyTurnFinalizeRefresh,
	syncAgyTurnWatermark,
	watchAgyTurnEnd,
	type AgySessionAdapterHost,
} from "./agy-session-adapter.js";
import {
	appendAgyDiscoveredSkills,
	findAgyMirrorConversationInWorkspaces,
	findAgyMirrorWorkspacePath,
	isAgyCodingEngineId,
	isAgyDriverId,
	isAgyEngineId,
	isAgyMirrorConversationId,
	resolveAgyDriverRouteKey,
	seedDefaultAgyModels,
	shouldAdoptAgyConversationEngine,
	shouldWatchAgyTranscript,
	type AgyModelEntry,
} from "./agy-session-helpers.js";
import type { AgyWakeupHost } from "./agy-wakeup-sync.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalConversation } from "./universal-types.js";

/** 插队（steer）设置：发送即插话开关与缓冲延迟 */
export interface SteerSettings {
	steerOnSend: boolean;
	delayMs: number;
}

/** 读取插队设置所需的最小宿主视图 */
export interface SteerSettingsHost {
	readonly clientId: string;
	readonly stateStore?: {
		getSettingsSnapshot(clientId: string): { agySteerOnSend?: boolean; agySteerDelaySec?: number } | undefined;
	};
}

/** 原生 agy-* 镜像会话跨工作区查找所需的存储视图 */
export interface MirrorConversationStore {
	loadConversation(cwd: string, id: string): UniversalConversation | null | undefined;
	listConversationSummaries(cwd: string): unknown;
}

/** 会话 transcript 同步钩子所需的最小宿主视图（AGY 族使用） */
export interface SessionSyncHost extends AgyWakeupHost {
	syncAgyWakeupForConv(conv: UniversalConversation | null | undefined, cwd: string, force?: boolean): boolean;
	watchAgyTranscript(
		conv: UniversalConversation | null | undefined,
		cwd: string,
		opts?: { forceTranscriptFallback?: boolean },
	): void;
}

/** 收尾钩子宿主：同时满足 AGY 适配层与 transcript 同步能力 */
export type TurnFinalizeSyncHost = AgySessionAdapterHost & SessionSyncHost;

/** 驱动会话钩子接口：默认引擎与 AGY 族引擎的唯一行为分叉点 */
export interface DriverSessionHooks {
	readonly engine: string;
	/** 是否为 AGY 族引擎（含 quick / q 变体） */
	readonly isAgyFamily: boolean;
	/** 是否为 AGY 编码模式引擎（agy / agy-acp） */
	readonly isAgyCoding: boolean;
	isAgyEngine(engineId: string | undefined | null): boolean;
	isAgyCodingEngine(engineId: string | undefined | null): boolean;
	isMirrorConversationId(id: string): boolean;
	resolveSteerSettings(host: SteerSettingsHost): SteerSettings;
	shouldForceFollowUp(params: { queue?: boolean; steerOnSend: boolean; capabilityQueue: boolean }): boolean;
	shouldAdoptConversationEngine(convEngine: string | undefined): boolean;
	shouldWatchTranscript(driverId: string, conv: UniversalConversation | null | undefined, disposed: boolean): boolean;
	resolveRouteKey(driverId: string, modelId: string | undefined): string;
	seedDefaultModels(driverId: string, modelsMap: Map<string, AgyModelEntry>): void;
	appendDiscoveredSkills(out: DiscoveredSkill[], cwd: string, driverId: string): void;
	findMirrorConversation(
		id: string,
		currentCwd: string,
		store: MirrorConversationStore,
	): { ws: string; conv: UniversalConversation } | null;
	findMirrorWorkspacePath(id: string, store: MirrorConversationStore): string | null;
	bindNativeListeners(host: AgySessionAdapterHost, driver: BaseAgentDriver): void;
	notifyAvailability(host: {
		disposed: boolean;
		driver: { id: string };
		emitNotice(level: "info" | "warning" | "error", text: string, textEn: string): void;
	}): void;
	/**
	 * 同步并监听会话 transcript（AGY 族专属）。
	 * codingOnly=true 时仅编码模式引擎（agy / agy-acp）执行，用于构造期恢复会话场景。
	 */
	syncConversationTranscript(
		host: TurnFinalizeSyncHost,
		conv: UniversalConversation | null | undefined,
		cwd: string,
		opts?: { codingOnly?: boolean },
	): void;
	scheduleTurnFinalizeRefresh(
		host: AgySessionAdapterHost,
		conv: UniversalConversation,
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
		},
		turnCwd: string,
		turnSid: string | null | undefined,
		turnMaxStepRef: { value: number },
	): void;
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
	watchTurnEnd(host: TurnFinalizeSyncHost, conv: UniversalConversation, turnDriverId: string, cwd: string): void;
	clearRollbackSyncSuppression(host: AgySessionAdapterHost, convId: string): void;
}

function readSteerDelayMs(host: SteerSettingsHost): number {
	const snap = host.stateStore?.getSettingsSnapshot(host.clientId);
	return Math.round(normalizeAgySteerDelaySec(snap?.agySteerDelaySec) * 1000);
}

/** 默认引擎实现：不触发任何 AGY 专属同步，仅保留跨引擎通用的延迟读取与队列判定 */
function createDefaultDriverSessionHooks(engine: string): DriverSessionHooks {
	return {
		engine,
		isAgyFamily: false,
		isAgyCoding: false,
		isAgyEngine: () => false,
		isAgyCodingEngine: () => false,
		isMirrorConversationId: () => false,
		resolveSteerSettings: (host) => ({
			steerOnSend: true,
			delayMs: readSteerDelayMs(host),
		}),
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
		scheduleTurnFinalizeRefresh: () => {},
		syncTurnWatermark: () => {},
		watchTurnEnd: () => {},
		clearRollbackSyncSuppression: () => {},
	};
}

/** AGY 族实现：所有 AGY 专属判断与同步委托 agy-* 适配层 */
function createAgyDriverSessionHooks(engine: string): DriverSessionHooks {
	return {
		engine,
		isAgyFamily: true,
		isAgyCoding: isAgyCodingEngineId(engine),
		isAgyEngine: (engineId) => isAgyEngineId(engineId),
		isAgyCodingEngine: (engineId) => isAgyCodingEngineId(engineId),
		isMirrorConversationId: (id) => isAgyMirrorConversationId(id),
		resolveSteerSettings: (host) => resolveAgySteerSettings(host),
		shouldForceFollowUp: ({ queue, steerOnSend, capabilityQueue }) => queue === true || !steerOnSend || capabilityQueue,
		shouldAdoptConversationEngine: (convEngine) => shouldAdoptAgyConversationEngine(engine, convEngine),
		shouldWatchTranscript: (driverId, conv, disposed) => shouldWatchAgyTranscript(driverId, conv, disposed),
		resolveRouteKey: (driverId, modelId) => resolveAgyDriverRouteKey(engine, driverId, modelId),
		seedDefaultModels: (driverId, modelsMap) => seedDefaultAgyModels(modelsMap, driverId),
		appendDiscoveredSkills: (out, cwd, driverId) => {
			if (isAgyDriverId(driverId)) appendAgyDiscoveredSkills(out, cwd);
		},
		findMirrorConversation: (id, currentCwd, store) => findAgyMirrorConversationInWorkspaces(id, currentCwd, store),
		findMirrorWorkspacePath: (id, store) => findAgyMirrorWorkspacePath(id, store),
		bindNativeListeners: (host, driver) => bindAgyNativeDriverListeners(host, driver),
		notifyAvailability: (host) => {
			if (host.driver.id === "agy") notifyAgyAvailability(host);
		},
		syncConversationTranscript: (host, conv, cwd, opts) => {
			if (opts?.codingOnly && !isAgyCodingEngineId(host.driver?.id)) return;
			host.syncAgyWakeupForConv(conv, cwd);
			host.watchAgyTranscript(conv, cwd);
		},
		scheduleTurnFinalizeRefresh: (host, conv, streamMsg, turnCwd, turnSid, turnMaxStepRef) =>
			scheduleAgyTurnFinalizeRefresh(host, conv, streamMsg, turnCwd, turnSid, turnMaxStepRef),
		syncTurnWatermark: (conv, turnDriver, finalText, lastStepUsage, turnMaxStepRef) =>
			syncAgyTurnWatermark(conv, turnDriver, finalText, lastStepUsage, turnMaxStepRef),
		watchTurnEnd: (host, conv, turnDriverId, cwd) => watchAgyTurnEnd(host, conv, turnDriverId, cwd),
		clearRollbackSyncSuppression: (host, convId) => {
			host.agyRollbackSyncSuppressed.delete(convId);
		},
	};
}

/** 按会话引擎创建驱动会话钩子：AGY 族走专属实现，其余走默认实现 */
export function createDriverSessionHooks(engine: string): DriverSessionHooks {
	if (isAgyEngineId(engine) || isAgyDriverId(engine)) return createAgyDriverSessionHooks(engine);
	return createDefaultDriverSessionHooks(engine);
}
