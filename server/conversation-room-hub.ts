/**
 * Pi 引擎全局会话 Room 中枢（基于共享内核 `RoomHubCore` 的薄适配器）。
 *
 * 职责：
 * - 把各 `ClientSession` 持有的活跃会话（含普通对话、子代理、`pi-delegate-*` 委派、`scheduler:*` 定时任务、Bot 私聊）
 *   登记为全局 Room，按规则推导 `origin` 与 `defaultAttachMode`；
 * - 通过 `RoomHubCore` 的 `sessionFile` / `driverSessionId` 二级索引与冲突新鲜度裁决，保证同一磁盘转录文件
 *   全进程只有一个活跃 Room（离线旧副本会被更新鲜的新副本替换）；
 * - 维护每个 `viewerClientId` 最近一次附着的 Room / 权限模式 / `viewSeq`，供 WS 层在
 *   `snapshot` / `snapshot_delta` 中统一透传 `viewSeq` / `origin` / `readOnly` / `subscriberCount`。
 *
 * 本模块不反向依赖 `agent-service` / `index`，只通过注入的 `clients` 读取器访问持有方，
 * 便于单测隔离与后续被其他引擎复用。
 */
import {
	type ConversationRegistry,
	type ConversationRegistryOptions,
	type ConversationRoomRecord,
	type RoomAttachModeSource,
} from "./conversation-registry.js";
import {
	RoomHubCore,
	type RoomHubConversationMeta,
	type RoomHubCoreAdapter,
	type RoomHubFreshness,
	type RoomHubPayloadBase,
	type RoomHubViewerState,
} from "./domains/session-core/room-hub-core.js";
import type { ConversationOrigin, RoomAttachMode, ServerMessage } from "./protocol.js";

/** Pi 引擎 Room 私有载荷：指向持有该会话的 ClientSession 与对话 ID。 */
export type PiRoomPayload = RoomHubPayloadBase;

/** 登记到 Room 的 Pi 会话最小字段（`Conversation` / `takeoverBriefs` 结果均满足）。 */
export interface PiHubConversation {
	id: string;
	cwd?: string;
	isSubagent?: boolean;
	parentId?: string;
	bot?: unknown;
	/** 会话是否正在流式生成（部分单测假体直接在会话上暴露该标记）。 */
	isStreaming?: boolean;
	/** 最近更新时间（可选；离线同文件冲突时用于比较新鲜度）。 */
	updatedAt?: number;
	/** 最近活动时间（Pi 真实 `Conversation.lastActiveAt` 字段）。 */
	lastActiveAt?: number;
	/** 兼容部分假体使用的 `lastActivityAt` 字段。 */
	lastActivityAt?: number;
	session?: {
		sessionFile?: string;
		sessionId?: string;
		isStreaming?: boolean;
		messages?: unknown[];
		agent?: { state?: { messages?: unknown[] } };
	};
	/** `takeoverBriefs` 返回的顶层 sessionFile（与 `session.sessionFile` 等价）。 */
	sessionFile?: string;
}

/** 持有方（ClientSession 或测试假体）读取会话的最小结构。 */
export interface HubClientLike {
	getConversation?(id: string): PiHubConversation | undefined;
	allConversations?(): PiHubConversation[];
	takeoverBriefs?(): PiHubConversation[];
	/** 当前在线连接数（缺失时按单测假体约定视为在线）。 */
	sinkCount?(): number;
	/** 该会话是否正在本端流式生成。 */
	conversationStreaming?(conv: PiHubConversation): boolean;
	/** 该会话是否处于完整忙碌态（流式/发送中/压缩中/非空闲）。 */
	isConversationBusy?(convId: string): boolean;
	/** 该会话内存快照对应的磁盘转录是否已陈旧。 */
	isConversationTranscriptStale?(convId: string): boolean;
}

/** 某个客户端当前的 Room 附着状态（含最近一次携带的 viewSeq）。 */
export type RoomViewerState = RoomHubViewerState;

/** `attach_conversation` 的定位入参（与协议字段对齐）。 */
export interface RoomAttachTarget {
	conversationId?: string;
	sessionFile?: string;
	sessionId?: string;
	mode?: RoomAttachMode;
	viewSeq?: number;
}

/** 按会话来源推导默认附着权限：附着他人会话默认只读观战，房主及手动切换可写入。 */
export function defaultAttachModeForOrigin(_origin: ConversationOrigin): RoomAttachMode {
	return "ro";
}

/**
 * 推导 Pi 会话的来源：
 * - 子代理 → `subagent`（`parentId` 指向父会话）；
 * - `pi-delegate-*` 持有方 → `delegate`；
 * - `scheduler:*` 持有方 → `scheduler`；
 * - 绑定 Bot 的会话 → `bot`；
 * - 其余 → `user`。
 */
export function deriveRoomOrigin(ownerClientId: string, conv: PiHubConversation): ConversationOrigin {
	if (conv.isSubagent) return "subagent";
	if (ownerClientId.startsWith("pi-delegate-")) return "delegate";
	if (ownerClientId.startsWith("scheduler:")) return "scheduler";
	if (conv.bot) return "bot";
	return "user";
}

function readSessionFile(conv: PiHubConversation): string | undefined {
	const fromSession = conv.session?.sessionFile;
	const raw = typeof fromSession === "string" && fromSession.trim() ? fromSession : conv.sessionFile;
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function readDriverSessionId(conv: PiHubConversation): string | undefined {
	const sid = conv.session?.sessionId;
	return typeof sid === "string" && sid.trim() ? sid.trim() : undefined;
}

/** 读取会话消息数（优先 session.messages，其次 session.agent.state.messages）。 */
function readMessageCount(conv: PiHubConversation): number | undefined {
	const direct = conv.session?.messages;
	if (Array.isArray(direct)) return direct.length;
	const agentMessages = conv.session?.agent?.state?.messages;
	return Array.isArray(agentMessages) ? agentMessages.length : undefined;
}

/** 读取会话新鲜度：消息数 + 更新时间（updatedAt / lastActiveAt / lastActivityAt）。 */
function readFreshness(conv: PiHubConversation): RoomHubFreshness {
	const messageCount = readMessageCount(conv);
	const updatedAt =
		typeof conv.updatedAt === "number"
			? conv.updatedAt
			: typeof conv.lastActiveAt === "number"
				? conv.lastActiveAt
				: typeof conv.lastActivityAt === "number"
					? conv.lastActivityAt
					: undefined;
	return { messageCount, updatedAt };
}

/** 列出某个持有方当前持有的全部会话（兼容真实 ClientSession 与测试假体）。 */
function listConversations(cs: unknown): PiHubConversation[] {
	if (!cs || typeof cs !== "object") return [];
	const client = cs as HubClientLike;
	if (typeof client.allConversations === "function") {
		try {
			return client.allConversations() ?? [];
		} catch {
			return [];
		}
	}
	if (typeof client.takeoverBriefs === "function") {
		try {
			return client.takeoverBriefs() ?? [];
		} catch {
			return [];
		}
	}
	return [];
}

/** 读取某个持有方的指定会话（不存在或读取抛错时返回 undefined）。 */
function readConversation(cs: unknown, convId: string): PiHubConversation | undefined {
	if (!cs || typeof cs !== "object" || !convId) return undefined;
	const client = cs as HubClientLike;
	if (typeof client.getConversation !== "function") return undefined;
	try {
		return client.getConversation(convId) ?? undefined;
	} catch {
		return undefined;
	}
}

/** 构造 Pi 引擎适配器：把持有方读取与新鲜度探测注入共享内核。 */
function createPiAdapter(
	clients: () => ReadonlyMap<string, unknown>,
): RoomHubCoreAdapter<PiRoomPayload, PiHubConversation> {
	return {
		engine: "pi",
		listOwnerEntries: () => clients(),
		getOwner: (ownerClientId) => clients().get(ownerClientId),
		listOwnerConversations: (owner) => listConversations(owner),
		findOwnerConversation: (owner, convId) => readConversation(owner, convId),
		isOwnerOnline: (owner) => {
			if (!owner || typeof owner !== "object") return false;
			const cs = owner as HubClientLike;
			// 兼容无 sinkCount 的单测假体：缺失视为在线，存在时按 >0 判定
			if (typeof cs.sinkCount !== "function") return true;
			try {
				return cs.sinkCount() > 0;
			} catch {
				return false;
			}
		},
		isConvStreaming: (owner, conv) => {
			const cs = owner && typeof owner === "object" ? (owner as HubClientLike) : undefined;
			if (cs && typeof cs.isConversationBusy === "function") {
				try {
					if (cs.isConversationBusy(conv.id) === true) return true;
				} catch {
					return true;
				}
			}
			if (cs && typeof cs.conversationStreaming === "function") {
				try {
					return cs.conversationStreaming(conv) === true;
				} catch {
					return conv.isStreaming === true;
				}
			}
			return conv.isStreaming === true;
		},
		isConvTranscriptStale: (owner, conv) => {
			const cs = owner && typeof owner === "object" ? (owner as HubClientLike) : undefined;
			if (!cs || typeof cs.isConversationTranscriptStale !== "function") return false;
			try {
				return cs.isConversationTranscriptStale(conv.id) === true;
			} catch {
				return false;
			}
		},
		getConvFreshness: (_owner, conv) => readFreshness(conv),
		extractMeta: (ownerClientId, conv): RoomHubConversationMeta => {
			const origin = deriveRoomOrigin(ownerClientId, conv);
			return {
				convId: String((conv as { id?: unknown }).id ?? "").trim(),
				origin,
				defaultAttachMode: defaultAttachModeForOrigin(origin),
				cwd: typeof conv.cwd === "string" ? conv.cwd : "",
				parentId:
					conv.isSubagent && typeof conv.parentId === "string" && conv.parentId.trim()
						? conv.parentId.trim()
						: undefined,
				sessionFile: readSessionFile(conv),
				driverSessionId: readDriverSessionId(conv),
			};
		},
	};
}

export class ConversationRoomHub {
	/** 全局会话注册表（唯一 ID 映射 / 二级索引 / 订阅者表 / 宽限期回收）。 */
	readonly registry: ConversationRegistry<PiRoomPayload>;
	private readonly core: RoomHubCore<PiRoomPayload, PiHubConversation>;

	constructor(clients: () => ReadonlyMap<string, unknown>, options: ConversationRegistryOptions<PiRoomPayload> = {}) {
		this.core = new RoomHubCore<PiRoomPayload, PiHubConversation>(createPiAdapter(clients), {
			registryOptions: options,
			monotonicViewSeq: false,
			autoIncrementViewSeqOnAttach: false,
			preferViewRoomForSharedFrame: true,
			autoReleaseLiveReadOnly: false,
			decorateConversations: false,
			injectSharedMetaForViewer: false,
			allowCwdFallback: false,
			allowTransferOnSync: false,
			requireViewerForDecoration: true,
			logTag: "conversation-room-hub",
		});
		this.registry = this.core.registry;
	}

	/** 记录客户端最近一次携带的视图附着序号（服务端原样回传，前端据此淘汰旧视图在途帧）。 */
	recordViewSeq(clientId: string, viewSeq: number | undefined): void {
		this.core.recordViewSeq(clientId, viewSeq);
	}

	/** 查询客户端最近一次携带的 `viewSeq`。 */
	viewSeqOf(clientId: string): number | undefined {
		return this.core.viewSeqOf(clientId);
	}

	/** 查询客户端当前的 Room 附着状态。 */
	viewerOf(clientId: string): RoomViewerState | undefined {
		return this.core.viewerOf(clientId);
	}

	/** 列出全部活跃 Room。 */
	listRooms(): ConversationRoomRecord<PiRoomPayload>[] {
		return this.core.listRooms();
	}

	/**
	 * 把某条 Pi 会话登记（或刷新）为全局 Room：
	 * - `roomId` 直接复用全局唯一的 `conversationId`（出生即不可变，跨 ClientSession 不再撞车）；
	 * - 同一归一化 `sessionFile` / `driverSessionId` 全进程最多只有一个活跃 Room，
	 *   冲突时按磁盘陈旧与新鲜度裁决：离线旧副本会被新写入替换，活跃流式旧 Room 不被抢占。
	 */
	registerConversation(
		ownerClientId: string,
		conv: PiHubConversation | undefined | null,
	): ConversationRoomRecord<PiRoomPayload> | undefined {
		return this.core.registerConversation(ownerClientId, conv);
	}

	/**
	 * 扫描全部在线/后台持有方，把其活跃会话登记进 Room 注册表，并清理已消失会话的陈旧 Room。
	 * 惰性调用（attach_conversation / set_room_mode 入口），避免侵入每个会话创建点。
	 */
	syncFromClients(): void {
		this.core.syncFromOwners();
	}

	/**
	 * 按 `conversationId`（roomId / 会话 ID）→ `sessionFile`（归一化）→ `sessionId`（driverSessionId）
	 * 的顺序查找活跃 Room。
	 */
	findRoom(target: RoomAttachTarget): ConversationRoomRecord<PiRoomPayload> | undefined {
		return this.core.findRoom(target);
	}

	/** 把客户端附着到指定 Room（记录权限模式、来源与 viewSeq；registry.attach 会自动解绑旧 Room）。 */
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

	/** 解除客户端在 Room 注册表中的附着（保留其最近一次 viewSeq，供后续帧淘汰使用）。 */
	detachViewer(clientId: string): void {
		this.core.detachViewer(clientId);
	}

	/** 切换客户端在指定 Room 上的附着权限（同步订阅记录与本地 viewer 状态）；未订阅该 Room 时返回 false。 */
	setMode(
		roomId: string,
		clientId: string,
		mode: RoomAttachMode,
		modeSource: RoomAttachModeSource = "manual",
	): boolean {
		return this.core.setMode(roomId, clientId, mode, modeSource);
	}

	/** 统计当前同屏订阅该 Room 的客户端数（订阅者 + 在线的非伪持有方，去重；含正在接收本帧的附着 viewer）。 */
	subscriberCount(room: ConversationRoomRecord<PiRoomPayload>, viewerClientId?: string): number {
		return this.core.subscriberCount(room, viewerClientId);
	}

	/**
	 * 为某个客户端收到的 `snapshot` / `snapshot_delta` 注入 `viewSeq` / `origin` / `readOnly` / `subscriberCount`。
	 * 非快照帧或该客户端从未附着过时原样返回。
	 */
	decorateFrame(clientId: string, msg: ServerMessage): ServerMessage {
		return this.core.decorateFrame(clientId, msg);
	}

	/** 房主持有方销毁时清理其 Room 与失效 viewer。 */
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
