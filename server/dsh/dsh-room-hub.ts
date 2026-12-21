/**
 * DSH 引擎全局会话 Room 中枢（基于共享内核 `RoomHubCore` 的薄适配器）。
 *
 * 职责：
 * - 把各 `DshClientSession` 持有的活跃 `DshConversation` 登记为全局 Room（`roomId` 复用会话 id，
 *   并索引底层 `sessionId`（driverSessionId）与 `sessionFile`）；
 * - 推导 `origin`（子代理为 `subagent`，其余为 `user`）与默认附着模式（附着他人默认只读 `ro`）；
 * - 维护每个 `clientId` 当前附着的 Room / 权限模式 / 单调 `viewSeq`；
 * - 为 `snapshot` / `snapshot_delta` 注入 `viewSeq` / `origin` / `readOnly` / `subscriberCount`，
 *   并在 `state.conversations` 存在时补齐 `roomId` / `origin` / `subscriberCount`；
 * - 将房主的流式增量与快照镜像广播给同屏订阅端（逐端装饰 Room 元数据）。
 *
 * 本模块只通过注入的 `sessions` 读取器访问持有方，不反向依赖 `dsh-agent-service`。
 */
import {
	type ConversationRegistry,
	type ConversationRegistryOptions,
	type ConversationRoomRecord,
	type RoomAttachModeSource,
} from "../conversation-registry.js";
import {
	RoomHubCore,
	type RoomHubConversationMeta,
	type RoomHubCoreAdapter,
	type RoomHubFreshness,
	type RoomHubPayloadBase,
	type RoomHubViewerState,
} from "../domains/session-core/room-hub-core.js";
import type { ConversationOrigin, EngineId, RoomAttachMode, ServerMessage } from "../protocol.js";

/** DSH 引擎 Room 私有载荷：指向持有该会话内存态的客户端会话与对话 ID。 */
export interface DshRoomPayload extends RoomHubPayloadBase {
	/** 持有该会话的 DshClientSession 的 clientId。 */
	ownerClientId: string;
	/** 对话 ID（与 roomId 一致，便于按会话定位）。 */
	convId: string;
}

/** 某个客户端当前的 Room 附着状态（含最近一次 viewSeq）。 */
export type DshRoomViewerState = RoomHubViewerState;

/** 附着目标入参（兼容 roomId / conversationId / sessionFile / sessionId / cwd 多种定位）。 */
export interface DshRoomTarget {
	conversationId?: string;
	roomId?: string;
	sessionFile?: string;
	sessionId?: string;
	cwd?: string;
	/** 旧 open_shared_conversation 兼容入口的持有方 clientId。 */
	owner?: string;
	mode?: RoomAttachMode;
	viewSeq?: number;
}

/** DSH 对话中供 Room 中枢读取的最小结构（避免反向依赖 dsh-conversation 的完整运行时字段）。 */
export interface DshRoomConversationLike {
	id: string;
	sessionId?: string;
	sessionFile?: string;
	cwd?: string;
	title?: string;
	isStreaming?: boolean;
	/** 兼容潜在的子代理标记（当前 DSH 普通对话均为 user 来源）。 */
	isSubagent?: boolean;
	parentId?: string;
	subagentParentId?: string;
	/** 内存消息列表（可选；离线同转录文件冲突时用于比较新鲜度）。 */
	messages?: unknown[];
	/** 最近事件时间（真实 `DshConversation.lastEventAt` 字段）。 */
	lastEventAt?: number;
	/** 会话创建时间（真实 `DshConversation.createdAt` 字段，兜底用）。 */
	createdAt?: number;
	/** 兼容假体可选的更新时间字段。 */
	updatedAt?: number;
}

/** 中枢访问 DshClientSession 所需的最小只读结构（便于测试注入假体）。 */
export interface DshRoomSessionLike {
	readonly ownerClientId: string;
	readonly currentCwd: string;
	readonly isDisposed: boolean;
	activeConversationId(): string;
	sinkCount(): number;
	/** 列出当前内存活跃会话。 */
	listRoomConversations(): DshRoomConversationLike[];
	/** 按 id 读取内存会话（兼容 sessionId / sessionFile 兜底匹配）。 */
	findRoomConversation(id: string): DshRoomConversationLike | undefined;
	/** 该会话是否正在本端流式生成。 */
	isConvStreamingLocal(convId: string): boolean;
}

/** 附着他人 DSH 会话默认只读观战，房主本人及手动切换可写入。 */
export function defaultAttachModeForDshOrigin(_origin: ConversationOrigin): RoomAttachMode {
	return "ro";
}

/** 推导 DSH 会话来源：带子代理标记 → `subagent`，否则 `user`。 */
export function deriveDshRoomOrigin(conv: DshRoomConversationLike): ConversationOrigin {
	return conv.isSubagent || conv.parentId || conv.subagentParentId ? "subagent" : "user";
}

function readParentId(conv: DshRoomConversationLike): string | undefined {
	const raw = conv.parentId ?? conv.subagentParentId;
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function readDriverSessionId(conv: DshRoomConversationLike): string | undefined {
	const sid = typeof conv.sessionId === "string" ? conv.sessionId.trim() : "";
	return sid || undefined;
}

function readConvCwd(conv: DshRoomConversationLike, fallback: string): string {
	const raw = typeof conv.cwd === "string" ? conv.cwd.trim() : "";
	return raw || fallback || "";
}

/** 把 unknown 持有方安全收窄为 DSH 会话最小结构。 */
function asDshSession(owner: unknown): DshRoomSessionLike | undefined {
	return owner && typeof owner === "object" ? (owner as DshRoomSessionLike) : undefined;
}

/** 适配器调用上下文：显式 `sessionCwd` 优先于持有方 `currentCwd` 兜底。 */
interface DshAdapterContext {
	explicitSessionCwd?: string;
}

/** 构造 DSH 引擎适配器：把持有方读取、流式探测与元数据提取注入共享内核。 */
function createDshAdapter(
	sessions: () => ReadonlyMap<string, DshRoomSessionLike>,
	engine: EngineId,
	ctx: DshAdapterContext,
): RoomHubCoreAdapter<DshRoomPayload, DshRoomConversationLike> {
	return {
		engine,
		listOwnerEntries: () => sessions(),
		getOwner: (ownerClientId) => sessions().get(ownerClientId),
		listOwnerConversations: (owner) => asDshSession(owner)?.listRoomConversations() ?? [],
		findOwnerConversation: (owner, convId) => asDshSession(owner)?.findRoomConversation(convId),
		isOwnerDisposed: (owner) => asDshSession(owner)?.isDisposed === true,
		isOwnerOnline: (owner) => {
			const session = asDshSession(owner);
			return Boolean(session && !session.isDisposed && session.sinkCount() > 0);
		},
		isConvStreaming: (owner, conv) => {
			const session = asDshSession(owner);
			if (!session || session.isDisposed) return false;
			return session.isConvStreamingLocal(conv.id) === true;
		},
		// 注：DSH 当前不跟踪磁盘 mtime/size 基线指纹，暂未接入 isConvTranscriptStale
		getConvFreshness: (_owner, conv): RoomHubFreshness => {
			const messageCount = Array.isArray(conv.messages) ? conv.messages.length : undefined;
			const rawTime = conv.lastEventAt ?? conv.updatedAt ?? conv.createdAt;
			const updatedAt = typeof rawTime === "number" && Number.isFinite(rawTime) ? rawTime : undefined;
			return { messageCount, updatedAt };
		},
		extractMeta: (_ownerClientId, conv, owner): RoomHubConversationMeta => {
			const origin = deriveDshRoomOrigin(conv);
			const session = asDshSession(owner);
			const ownerCwd = typeof session?.currentCwd === "string" ? session.currentCwd : "";
			return {
				convId: typeof conv.id === "string" ? conv.id.trim() : "",
				origin,
				defaultAttachMode: defaultAttachModeForDshOrigin(origin),
				cwd: readConvCwd(conv, ctx.explicitSessionCwd ?? ownerCwd),
				parentId: origin === "subagent" ? readParentId(conv) : undefined,
				sessionFile: conv.sessionFile,
				driverSessionId: readDriverSessionId(conv),
			};
		},
	};
}

export class DshRoomHub {
	/** 全局会话注册表（唯一 ID 映射 / driverSessionId 索引 / 订阅者表 / 宽限期回收）。 */
	readonly registry: ConversationRegistry<DshRoomPayload>;
	private readonly core: RoomHubCore<DshRoomPayload, DshRoomConversationLike>;
	private readonly adapterContext: DshAdapterContext = {};

	constructor(
		sessions: () => ReadonlyMap<string, DshRoomSessionLike>,
		engine: EngineId,
		options: ConversationRegistryOptions<DshRoomPayload> = {},
	) {
		const adapter = createDshAdapter(sessions, engine, this.adapterContext);
		this.core = new RoomHubCore<DshRoomPayload, DshRoomConversationLike>(adapter, {
			registryOptions: options,
			monotonicViewSeq: true,
			autoIncrementViewSeqOnAttach: true,
			preferViewRoomForSharedFrame: false,
			autoReleaseLiveReadOnly: true,
			decorateConversations: true,
			injectSharedMetaForViewer: true,
			allowCwdFallback: true,
			allowTransferOnSync: true,
			requireViewerForDecoration: false,
			logTag: "dsh-room-hub",
		});
		this.registry = this.core.registry;
	}

	/**
	 * 房主会话销毁/释放时清理其持有的 Room：先同步注册表（可能已转移给其他持有方），
	 * 仍归属该房主的 Room 立即驱逐，并清空所有观战端附着态。
	 */
	onOwnerDisposed(ownerClientId: string): void {
		this.core.onOwnerDisposed(ownerClientId);
	}

	/** 彻底移除某客户端的 viewer 记录（会话销毁时调用，不再保留 viewSeq 残留）。 */
	removeViewer(clientId: string): void {
		this.core.removeViewer(clientId);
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
	viewerOf(clientId: string): DshRoomViewerState | undefined {
		return this.core.viewerOf(clientId);
	}

	/** 列出全部活跃 Room（供 listRooms 入口消费）。 */
	listRooms(): ConversationRoomRecord<DshRoomPayload>[] {
		return this.core.listRooms();
	}

	/**
	 * 把某个活跃 DshConversation 登记（或刷新）为全局 Room：
	 * - `roomId` 复用全局唯一的会话 id；
	 * - `sessionId` 作为 driverSessionId 二级索引，冲突时按陈旧与新鲜度裁决；
	 * - 附着默认模式为只读 `ro`。
	 * `sessionCwd` 为显式兜底 cwd（缺省时回落到持有方 `currentCwd`）。
	 */
	registerConversation(
		ownerClientId: string,
		conv: DshRoomConversationLike | undefined | null,
		sessionCwd = "",
	): ConversationRoomRecord<DshRoomPayload> | undefined {
		if (!conv || typeof conv !== "object") return undefined;
		// 显式 sessionCwd 只在本次同步登记内生效，避免污染后续扫描
		this.adapterContext.explicitSessionCwd = sessionCwd || undefined;
		try {
			return this.core.registerConversation(ownerClientId, conv);
		} finally {
			this.adapterContext.explicitSessionCwd = undefined;
		}
	}

	/**
	 * 扫描全部活跃会话宿主，把其内存会话登记进 Room 注册表，并清理已消失会话的陈旧 Room。
	 * 惰性调用（attachRoom / setRoomMode / hasRoom 入口），避免侵入每个会话创建点。
	 */
	syncFromSessions(): void {
		this.core.syncFromOwners();
	}

	/**
	 * 按 `roomId` / `conversationId` → `sessionFile` → `sessionId`（driverSessionId）→ `cwd`
	 * 的顺序查找活跃 Room。
	 */
	findRoom(target: DshRoomTarget): ConversationRoomRecord<DshRoomPayload> | undefined {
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

	/** 包装订阅端 send：统一注入 Room 帧装饰并登记，避免 broadcastFrame 二次装饰。 */
	wrapSend(clientId: string, send: (msg: ServerMessage) => void): (msg: ServerMessage) => void {
		return this.core.wrapSend(clientId, send);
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
	subscriberCount(room: ConversationRoomRecord<DshRoomPayload>, viewerClientId?: string): number {
		return this.core.subscriberCount(room, viewerClientId);
	}

	/**
	 * 将房主会话产生的帧（快照 / 增量 / 工具状态等）镜像广播给该 Room 的所有订阅端：
	 * 逐端注入 `viewSeq` / `origin` / `readOnly` / `subscriberCount` 后投递，单端发送失败不影响其余端。
	 * 返回成功送达的端数。
	 */
	broadcastFrame(roomId: string, msg: ServerMessage, excludeClientId?: string): number {
		return this.core.broadcastFrame(roomId, msg, excludeClientId);
	}

	/**
	 * 为某个客户端收到的 `snapshot` / `snapshot_delta` 注入
	 * `viewSeq` / `origin` / `readOnly` / `subscriberCount`，并补齐 `state.conversations`。
	 */
	decorateFrame(clientId: string, msg: ServerMessage): ServerMessage {
		return this.core.decorateFrame(clientId, msg);
	}

	/** 销毁注册表（清理所有宽限期定时器与索引）。 */
	dispose(): void {
		this.core.dispose();
	}
}
