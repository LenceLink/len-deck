/**
 * 会话核心域统一出口（ARCH-02 / Wave 4 主题 4F）。
 *
 * Strangler 模式：先把三套引擎里重复的「快照节流」与「设置预设」两段逻辑抽成域 Host，
 * 引擎侧保留同名对外方法并改为一行委托，签名与可见行为保持不变；
 * 后续再按同样方式把其它共性（投递门、审批、工具闸门）逐个搬进本目录。
 */

export {
	DEFAULT_SNAPSHOT_INTERVAL_MS,
	SnapshotSchedulerHost,
	type SnapshotSchedulerHostOptions,
} from "./snapshot-scheduler-host.js";
export {
	MAX_SNAPSHOT_DELTA_REPLACE_TAIL,
	SnapshotEmitter,
	computeMessagesDelta,
	isAppendOnlyMessages,
	stripTurnDiffPatches,
	type SnapshotFrame,
	type SnapshotFrameOptions,
} from "./snapshot-emitter.js";
export {
	SettingsPresetHost,
	type SettingsPresetHostDeps,
	type SettingsPresetLike,
	type SettingsPresetNoticeLevel,
	type SettingsPresetNoticeProfile,
} from "./settings-preset-host.js";
export {
	RoomHubCore,
	type RoomHubConversationMeta,
	type RoomHubCoreAdapter,
	type RoomHubCoreOptions,
	type RoomHubFreshness,
	type RoomHubPayloadBase,
	type RoomHubTarget,
	type RoomHubViewerState,
} from "./room-hub-core.js";
export {
	WorkspaceFilesHost,
	createStandardFilesPort,
	type StandardFilesPortOptions,
	type WorkspaceFilesHostOptions,
} from "./workspace-files-host.js";
export { createStandardModelProviderPort, type StandardModelProviderPortOptions } from "./model-provider-port.js";
