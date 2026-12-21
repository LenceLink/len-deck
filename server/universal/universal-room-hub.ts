/**
 * Universal 引擎（agy / agy-acp / agy-quick / claude / codex / codebuddy-acp）全局会话 Room 中枢。
 *
 * 本模块是基于共享内核 `RoomHubCore` 的薄适配器，仅负责：
 * - 通过 `UniversalRoomSessionLike` 读取各 `UniversalSession` 持有的活跃 `UniversalConversation`；
 * - 推导 Universal 会话的 `origin`（子代理为 `subagent`，其余为 `user`）、默认附着模式（统一 `ro`）与 `cwd`；
 * - 向内核注入 Universal 的持有方在线 / 销毁、会话流式态与新鲜度语义。
 *
 * Room 登记、二级索引（`driverSessionId`）、冲突新鲜度裁决、viewer 状态、帧装饰与 `viewSeq` 语义
 * 均由 `RoomHubCore` 统一实现。
 */
import type {
	ConversationRegistry,
	ConversationRegistryOptions,
	ConversationRoomRecord,
	RoomAttachModeSource,
} from "../conversation-registry.js";
import {
	RoomHubCore,
	type RoomHubConversationMeta,
	type RoomHubCoreAdapter,
	type RoomHubFreshness,
	type RoomHubPayloadBase,
	type RoomHubTarget,
	type RoomHubViewerState,
} from "../domains/session-core/room-hub-core.js";
import type { ConversationOrigin, EngineId, RoomAttachMode, ServerMessage } from "../protocol.js";
import type { UniversalConversation } from "./universal-types.js";

/** Universal 引擎 Room 私有载荷：指向持有该会话内存态的客户端会话与对话 ID。 */
export type UniversalRoomPayload = RoomHubPayloadBase;

/** 某个客户端当前的 Room 附着状态（含最近一次 viewSeq）。 */
export type UniversalRoomViewerState = RoomHubViewerState;

/** 附着目标入参（兼容 roomId / conversationId / sessionFile / sessionId / cwd 多种定位）。 */
export type UniversalRoomTarget = RoomHubTarget;

/** 中枢访问 UniversalSession 所需的最小只读结构（便于测试注入假体）。 */
export interface UniversalRoomSessionLike {
	readonly ownerClientId: string;
	readonly currentCwd: string;
	readonly isDisposed: boolean;
	activeConversationId(): string;
	sinkCount(): number;
	/** 列出当前内存活跃会话（含后台运行中轮次与子代理会话）。 */
	listRoomConversations(): UniversalConversation[];
	/** 按 id 读取内存会话（含后台轮次）。 */
	findRoomConversation(id: string): UniversalConversation | undefined;
	/** 该会话是否正在本端流式生成。 */
	isConvStreamingLocal(convId: string): boolean;
}

/** 按会话来源推导默认附着权限：附着他人会话默认只读观战，房主及手动切换可写入。 */
export function defaultAttachModeForUniversalOrigin(_origin: ConversationOrigin): RoomAttachMode {
	return "ro";
}

/** 推导 Universal 会话来源：有 `subagentParentId`（或标记为子代理）→ `subagent`，否则 `user`。 */
export function deriveUniversalRoomOrigin(conv: UniversalConversation): ConversationOrigin {
	return conv.subagentParentId || conv.isSubagent ? "subagent" : "user";
}

function readParentId(conv: UniversalConversation): string | undefined {
	const raw = typeof conv.subagentParentId === "string" ? conv.subagentParentId.trim() : "";
	return raw || undefined;
}

function readDriverSessionId(conv: UniversalConversation): string | undefined {
	const sid = typeof conv.driverSessionId === "string" ? conv.driverSessionId.trim() : "";
	return sid || undefined;
}

function readConvCwd(conv: UniversalConversation, fallback: string): string {
	const raw = typeof conv.cwd === "string" ? conv.cwd.trim() : "";
	return raw || fallback || "";
}

/** 把持有方对象安全收窄为 `UniversalRoomSessionLike`。 */
function asRoomSession(owner: unknown): UniversalRoomSessionLike | undefined {
	return owner && typeof owner === "object" ? (owner as UniversalRoomSessionLike) : undefined;
}

/**
 * 构造 Universal 引擎适配器：把持有方读取、在线态、流式态与新鲜度探测注入共享内核。
 * `getSessionCwdOverride` 用于把外部显式传入的 `sessionCwd` 作为本次注册的 cwd 兜底。
 */
function createUniversalAdapter(
	sessions: () => ReadonlyMap<string, UniversalRoomSessionLike>,
	engine: EngineId,
	getSessionCwdOverride: () => string,
): RoomHubCoreAdapter<UniversalRoomPayload, UniversalConversation> {
	return {
		engine,
		listOwnerEntries: () => sessions(),
		getOwner: (ownerClientId) => sessions().get(ownerClientId),
		listOwnerConversations: (owner) => {
			const session = asRoomSession(owner);
			return session ? (session.listRoomConversations() ?? []) : [];
		},
		findOwnerConversation: (owner, convId) => {
			const session = asRoomSession(owner);
			return session && convId ? session.findRoomConversation(convId) : undefined;
		},
		isOwnerDisposed: (owner) => asRoomSession(owner)?.isDisposed === true,
		// 持有方在线语义：会话未销毁且仍有活跃 sink（连接）
		isOwnerOnline: (owner) => {
			const session = asRoomSession(owner);
			return Boolean(session && !session.isDisposed && session.sinkCount() > 0);
		},
		isConvStreaming: (owner, conv) => {
			const session = asRoomSession(owner);
			return Boolean(session && !session.isDisposed && session.isConvStreamingLocal(conv.id));
		},
		// 注：Universal 多驱动尚无统一磁盘转录指纹基线，暂未接入 isConvTranscriptStale
		getConvFreshness: (_owner, conv): RoomHubFreshness => ({
			messageCount:
				typeof conv.messageCount === "number"
					? conv.messageCount
					: Array.isArray(conv.messages)
						? conv.messages.length
						: undefined,
			updatedAt: typeof conv.updatedAt === "number" ? conv.updatedAt : undefined,
		}),
		extractMeta: (ownerClientId, conv, owner): RoomHubConversationMeta => {
			const origin = deriveUniversalRoomOrigin(conv);
			const session = asRoomSession(owner);
			// 显式传入的 sessionCwd 优先，其次回落到持有方当前工作目录
			const fallbackCwd = getSessionCwdOverride() || session?.currentCwd || "";
			return {
				convId: String((conv as { id?: unknown }).id ?? "").trim(),
				origin,
				defaultAttachMode: defaultAttachModeForUniversalOrigin(origin),
				cwd: readConvCwd(conv, fallbackCwd),
				parentId: origin === "subagent" ? readParentId(conv) : undefined,
				driverSessionId: readDriverSessionId(conv),
			};
		},
	};
}

export class UniversalRoomHub {
	/** 全局会话注册表（唯一 ID 映射 / driverSessionId 索引 / 订阅者表 / 宽限期回收）。 */
	readonly registry: ConversationRegistry<UniversalRoomPayload>;
	private readonly core: RoomHubCore<UniversalRoomPayload, UniversalConversation>;
	/** 显式传入 `registerConversation` 的 sessionCwd（仅同步注册调用期间生效）。 */
	private pendingSessionCwd = "";

	constructor(
		sessions: () => ReadonlyMap<string, UniversalRoomSessionLike>,
		engine: EngineId,
		options: ConversationRegistryOptions<UniversalRoomPayload> = {},
	) {
		this.core = new RoomHubCore<UniversalRoomPayload, UniversalConversation>(
			createUniversalAdapter(sessions, engine, () => this.pendingSessionCwd),
			{
				registryOptions: options,
				// 精确对齐 Universal 既有语义
				monotonicViewSeq: true,
				autoIncrementViewSeqOnAttach: true,
				preferViewRoomForSharedFrame: false,
				autoReleaseLiveReadOnly: true,
				decorateConversations: true,
				injectSharedMetaForViewer: false,
				allowCwdFallback: true,
				allowTransferOnSync: true,
				requireViewerForDecoration: false,
				logTag: "universal-room-hub",
			},
		);
		this.registry = this.core.registry;
	}

	/** 记录客户端最近一次携带的 viewSeq（单调取大，避免旧视图序号回退）。 */
	recordViewSeq(clientId: string, viewSeq: number | undefined): void {
		this.core.recordViewSeq(clientId, viewSeq);
	}

	/** 查询客户端最近一次携带的 viewSeq。 */
	viewSeqOf(clientId: string): number | undefined {
		return this.core.viewSeqOf(clientId);
	}

	/** 查询客户端当前的 Room 附着状态。 */
	viewerOf(clientId: string): UniversalRoomViewerState | undefined {
		return this.core.viewerOf(clientId);
	}

	/** 列出全部活跃 Room。 */
	listRooms(): ConversationRoomRecord<UniversalRoomPayload>[] {
		return this.core.listRooms();
	}

	/**
	 * 把某个活跃 UniversalConversation 登记（或刷新）为全局 Room：
	 * - `roomId` 直接复用全局唯一的会话 id（出生即不可变）；
	 * - `driverSessionId` 作为二级索引，冲突时由内核按流式态与新鲜度裁决（离线旧副本会被更新鲜的新副本替换）；
	 * - 默认附着模式统一为 `ro`（子代理与普通会话一致）。
	 */
	registerConversation(
		ownerClientId: string,
		conv: UniversalConversation | undefined | null,
		sessionCwd = "",
	): ConversationRoomRecord<UniversalRoomPayload> | undefined {
		if (!sessionCwd) return this.core.registerConversation(ownerClientId, conv);
		this.pendingSessionCwd = sessionCwd;
		try {
			return this.core.registerConversation(ownerClientId, conv);
		} finally {
			this.pendingSessionCwd = "";
		}
	}

	/**
	 * 扫描全部活跃会话宿主，把其内存会话登记进 Room 注册表，并清理已消失会话的陈旧 Room。
	 * 惰性调用（attach_conversation / set_room_mode / hasRoom 入口），避免侵入每个会话创建点。
	 */
	syncFromSessions(): void {
		this.core.syncFromOwners();
	}

	/**
	 * 按 `roomId` / `conversationId` → `sessionFile` → `sessionId`（driverSessionId）→ `cwd`
	 * 的顺序查找活跃 Room。
	 */
	findRoom(target: UniversalRoomTarget): ConversationRoomRecord<UniversalRoomPayload> | undefined {
		return this.core.findRoom(target);
	}

	/** 把客户端附着到指定 Room（记录权限模式、来源与单调 viewSeq；registry.attach 会自动解绑旧 Room）。 */
	attachViewer(
		roomId: string,
		clientId: string,
		mode: RoomAttachMode,
		send: (msg: ServerMessage) => void,
		viewSeq?: number,
		modeSource?: RoomAttachModeSource,
	): boolean {
		return this.core.attachViewer(roomId, clientId, mode, send, viewSeq, modeSource);
	}

	/** 解除客户端在 Room 注册表中的附着（保留最近 viewSeq，供后续帧淘汰使用）。 */
	detachViewer(clientId: string): void {
		this.core.detachViewer(clientId);
	}

	/** 切换客户端在指定 Room 上的附着权限（同步订阅记录与本地 viewer 状态）。 */
	setMode(
		roomId: string,
		clientId: string,
		mode: RoomAttachMode,
		modeSource: RoomAttachModeSource = "manual",
	): boolean {
		return this.core.setMode(roomId, clientId, mode, modeSource);
	}

	/** 仅向指定订阅者单播消息（未订阅或发送抛错返回 false）。 */
	unicast(roomId: string, clientId: string, msg: ServerMessage): boolean {
		return this.core.unicast(roomId, clientId, msg);
	}

	/** 客户端切换会话时同步退订旧 Room（目标仍是当前附着 Room 时保持订阅）。 */
	onConversationSwitched(clientId: string, convId: string): void {
		this.core.onConversationSwitched(clientId, convId);
	}

	/** 统计当前同屏订阅该 Room 的客户端数（订阅者 + 在线的持有方，去重）。 */
	subscriberCount(room: ConversationRoomRecord<UniversalRoomPayload>, viewerClientId?: string): number {
		return this.core.subscriberCount(room, viewerClientId);
	}

	/**
	 * 为某个客户端收到的 `snapshot` / `snapshot_delta` 注入
	 * `viewSeq` / `origin` / `readOnly` / `subscriberCount`，并补齐 `state.conversations`。
	 */
	decorateFrame(clientId: string, msg: ServerMessage): ServerMessage {
		return this.core.decorateFrame(clientId, msg);
	}

	/** 房主持有方销毁时清理其 Room（先同步以处理归属转移）并清理失效 viewer。 */
	onOwnerDisposed(ownerClientId: string): void {
		this.core.onOwnerDisposed(ownerClientId);
	}

	/** 彻底移除某客户端的 viewer 记录与 Room 附着。 */
	removeViewer(clientId: string): void {
		this.core.removeViewer(clientId);
	}

	/** 销毁注册表（清理所有宽限期定时器与索引）。 */
	dispose(): void {
		this.core.dispose();
	}
}
