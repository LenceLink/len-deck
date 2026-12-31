import type { ConversationRegistryOptions, RoomAttachModeSource } from "../../conversation-registry.js";
import type { ConversationOrigin, EngineId, RoomAttachMode } from "../../protocol.js";

/** 引擎私有 Room 载荷基础结构（各引擎可扩展字段）。 */
export interface RoomHubPayloadBase {
	ownerClientId: string;
	convId: string;
}

/** 客户端当前的 Room 附着状态。 */
export interface RoomHubViewerState {
	roomId?: string;
	mode?: RoomAttachMode;
	modeSource?: RoomAttachModeSource;
	viewSeq?: number;
}

/** Room 定位入参（兼容 conversationId / roomId / sessionFile / sessionId / cwd）。 */
export interface RoomHubTarget {
	conversationId?: string;
	roomId?: string;
	sessionFile?: string;
	sessionId?: string;
	cwd?: string;
	mode?: RoomAttachMode;
	viewSeq?: number;
}

/** 从引擎会话对象提取的 Room 元数据。 */
export interface RoomHubConversationMeta {
	convId: string;
	origin: ConversationOrigin;
	defaultAttachMode: RoomAttachMode;
	cwd: string;
	parentId?: string;
	sessionFile?: string;
	driverSessionId?: string;
}

/** 会话新鲜度（离线同文件冲突裁决依据）。 */
export interface RoomHubFreshness {
	messageCount?: number;
	updatedAt?: number;
}

/** 引擎适配器：核心只通过它读取持有方与提取元数据。 */
export interface RoomHubCoreAdapter<TRoomPayload extends RoomHubPayloadBase, TConv> {
	engine: EngineId;
	listOwners?(): Iterable<[string, unknown]>;
	listOwnerEntries?(): Iterable<[string, unknown]>;
	getOwner?(ownerClientId: string): unknown | undefined;
	listOwnerConversations(owner: unknown): TConv[];
	findOwnerConversation(owner: unknown, convId: string): TConv | undefined;
	isOwnerDisposed?(owner: unknown): boolean;
	isOwnerOnline(owner: unknown): boolean;
	isConvStreaming(owner: unknown, conv: TConv): boolean;
	isConvTranscriptStale?(owner: unknown, conv: TConv): boolean;
	getConvFreshness?(owner: unknown, conv: TConv): RoomHubFreshness;
	extractMeta(ownerClientId: string, conv: TConv, owner: unknown): RoomHubConversationMeta;
}

/** Room 中枢内核选项：对齐三引擎既有语义差异（Pi / Universal / DSH）。 */
export interface RoomHubCoreOptions<TRoomPayload extends RoomHubPayloadBase = RoomHubPayloadBase> {
	registryOptions?: ConversationRegistryOptions<TRoomPayload>;
	monotonicViewSeq?: boolean;
	autoIncrementViewSeqOnAttach?: boolean;
	preferViewRoomForSharedFrame?: boolean;
	autoReleaseLiveReadOnly?: boolean;
	decorateConversations?: boolean;
	injectSharedMetaForViewer?: boolean;
	allowCwdFallback?: boolean;
	allowTransferOnSync?: boolean;
	requireViewerForDecoration?: boolean;
	logTag?: string;
}
