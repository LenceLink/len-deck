/**
 * AGY 族驱动会话钩子实现：将 AGY 专属判断与同步委托 agy-* 适配层。
 * 引擎专属字段访问全部在本模块内通过宿主适配完成，driver-session-hooks.ts 保持零引擎名。
 */
import type { BaseAgentDriver } from "../driver-base.js";
import type {
	DriverHookHost,
	DriverSessionHooks,
	PostTurnUsageRefreshParams,
	SessionTitleSyncParams,
} from "../driver-session-hooks.js";
import {
	bindAgyNativeDriverListeners,
	notifyAgyAvailability,
	reconcileAgyTurnFinalizeStats,
	resolveAgySteerSettings,
	scheduleAgySessionTitleSync,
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
} from "./agy-session-helpers.js";
import type { UniversalConversation } from "../universal-types.js";

/** AGY 钩子内部使用的宿主视图：在通用宿主之上补齐 AGY 专属字段 */
type AgyHookHost = AgySessionAdapterHost & {
	syncAgyWakeupForConv(conv: UniversalConversation | null | undefined, cwd: string, force?: boolean): boolean;
	watchAgyTranscript(
		conv: UniversalConversation | null | undefined,
		cwd: string,
		opts?: { forceTranscriptFallback?: boolean },
	): void;
};

/** 将通用宿主适配为 AGY 适配层所需的强类型宿主（运行时由 UniversalSession 满足） */
function asAgyHost(host: DriverHookHost): AgyHookHost {
	return host as unknown as AgyHookHost;
}

/** AGY 族实现：所有 AGY 专属判断与同步委托 agy-* 适配层 */
export function createAgyDriverSessionHooks(engine: string): DriverSessionHooks | null {
	if (!isAgyEngineId(engine) && !isAgyDriverId(engine)) return null;
	return {
		engine,
		supportsTranscriptSync: true,
		supportsCodingTranscriptSync: isAgyCodingEngineId(engine),
		supportsEngineTranscriptSync: (engineId) => isAgyEngineId(engineId),
		supportsCodingTranscriptSyncFor: (engineId) => isAgyCodingEngineId(engineId),
		isMirrorConversationId: (id) => isAgyMirrorConversationId(id),
		resolveSteerSettings: (host) =>
			resolveAgySteerSettings({
				clientId: host.clientId,
				stateStore: host.stateStore
					? {
							getSettingsSnapshot: (clientId) => {
								const snap = host.stateStore?.getSettingsSnapshot(clientId);
								return snap && typeof snap === "object"
									? (snap as { agySteerOnSend?: boolean; agySteerDelaySec?: number })
									: undefined;
							},
						}
					: undefined,
			}),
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
		bindNativeListeners: (host: DriverHookHost, driver: BaseAgentDriver) =>
			bindAgyNativeDriverListeners(asAgyHost(host), driver),
		notifyAvailability: (host) => {
			if (host.driver.id === "agy") notifyAgyAvailability(host);
		},
		syncConversationTranscript: (host, conv, cwd, opts) => {
			const agyHost = asAgyHost(host);
			if (opts?.codingOnly && !isAgyCodingEngineId(agyHost.driver?.id)) return;
			agyHost.syncAgyWakeupForConv?.(conv, cwd);
			agyHost.watchAgyTranscript?.(conv, cwd);
		},
		reconcileTurnFinalizeStats: (host, conv, convEngine, streamMsg) => {
			if (!isAgyEngineId(convEngine)) return;
			reconcileAgyTurnFinalizeStats(asAgyHost(host), conv, streamMsg);
		},
		schedulePostTurnUsageRefresh: (host: DriverHookHost, params: PostTurnUsageRefreshParams) => {
			if (!isAgyEngineId(params.convEngine)) return;
			scheduleAgyTurnFinalizeRefresh(
				asAgyHost(host),
				params.conv,
				params.streamMsg,
				params.turnCwd,
				params.turnSid,
				params.turnMaxStepRef,
				{ skipSyncReconcile: params.skipSyncReconcile },
			);
		},
		scheduleSessionTitleSync: (host: DriverHookHost, params: SessionTitleSyncParams) =>
			scheduleAgySessionTitleSync(asAgyHost(host), params),
		syncTurnWatermark: (conv, turnDriver, finalText, lastStepUsage, turnMaxStepRef) =>
			syncAgyTurnWatermark(conv, turnDriver, finalText, lastStepUsage, turnMaxStepRef),
		watchTurnEnd: (host, conv, turnDriverId, cwd) => watchAgyTurnEnd(asAgyHost(host), conv, turnDriverId, cwd),
		clearRollbackSyncSuppression: (host, convId) => {
			asAgyHost(host).agyRollbackSyncSuppressed?.delete(convId);
		},
	};
}
