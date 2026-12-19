/**
 * Pi 引擎全局会话 Room 中枢（阶段 1：把 Pi 的活跃会话统一登记进 `ConversationRegistry`）。
 *
 * 职责：
 * - 把各 `ClientSession` 持有的活跃会话（含普通对话、子代理、`pi-delegate-*` 委派、`scheduler:*` 定时任务、Bot 私聊）
 *   登记为全局 Room，按规则推导 `origin` 与 `defaultAttachMode`；
 * - 通过 `ConversationRegistry` 的 `sessionFile` / `driverSessionId` 二级索引保证同一磁盘转录文件全进程只有一个活跃 Room；
 * - 维护每个 `viewerClientId` 最近一次附着的 Room / 权限模式 / `viewSeq`，供 WS 层在
 *   `snapshot` / `snapshot_delta` 中统一透传 `viewSeq` / `origin` / `readOnly` / `subscriberCount`。
 *
 * 本模块不反向依赖 `agent-service` / `index`，只通过注入的 `clients` 读取器访问持有方，
 * 便于单测隔离与后续被其他引擎复用。
 */
import {
	ConversationRegistry,
	type ConversationRegistryOptions,
	type ConversationRoomRecord,
	type RoomAttachModeSource,
} from "./conversation-registry.js";
import { isPseudoClientId } from "./client-id-utils.js";
import type { ConversationOrigin, RoomAttachMode, ServerMessage } from "./protocol.js";

/** Pi 引擎 Room 私有载荷：指向持有该会话的 ClientSession 与对话 ID。 */
export interface PiRoomPayload {
	ownerClientId: string;
	convId: string;
}

/** 登记到 Room 的 Pi 会话最小字段（`Conversation` / `takeoverBriefs` 结果均满足）。 */
export interface PiHubConversation {
	id: string;
	cwd?: string;
	isSubagent?: boolean;
	parentId?: string;
	bot?: unknown;
	session?: { sessionFile?: string; sessionId?: string };
	/** `takeoverBriefs` 返回的顶层 sessionFile（与 `session.sessionFile` 等价）。 */
	sessionFile?: string;
}

/** 持有方（ClientSession 或测试假体）读取会话的最小结构。 */
export interface HubClientLike {
	getConversation?(id: string): PiHubConversation | undefined;
	allConversations?(): PiHubConversation[];
	takeoverBriefs?(): PiHubConversation[];
}

/** 某个客户端当前的 Room 附着状态（含最近一次携带的 viewSeq）。 */
export interface RoomViewerState {
	roomId?: string;
	mode?: RoomAttachMode;
	/** 当前 mode 的来源：auto-live 在对端回合结束后可自动释放回默认权限。 */
	modeSource?: RoomAttachModeSource;
	viewSeq?: number;
}

/** `attach_conversation` 的定位入参（与协议字段对齐）。 */
export interface RoomAttachTarget {
	conversationId?: string;
	sessionFile?: string;
	sessionId?: string;
	mode?: RoomAttachMode;
	viewSeq?: number;
}

/** 按会话来源推导默认附着权限：delegate / scheduler 默认只读，其余默认可写。 */
export function defaultAttachModeForOrigin(origin: ConversationOrigin): RoomAttachMode {
	return origin === "delegate" || origin === "scheduler" ? "ro" : "rw";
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

export class ConversationRoomHub {
	/** 全局会话注册表（唯一 ID 映射 / 二级索引 / 订阅者表 / 宽限期回收）。 */
	readonly registry: ConversationRegistry<PiRoomPayload>;
	/** 每个客户端最近一次附着的 Room / 权限模式 / viewSeq。 */
	private readonly viewers = new Map<string, RoomViewerState>();
	private readonly clients: () => ReadonlyMap<string, unknown>;

	constructor(clients: () => ReadonlyMap<string, unknown>, options: ConversationRegistryOptions<PiRoomPayload> = {}) {
		this.clients = clients;
		this.registry = new ConversationRegistry<PiRoomPayload>(options);
	}

	/** 记录客户端最近一次携带的视图附着序号（服务端原样回传，前端据此淘汰旧视图在途帧）。 */
	recordViewSeq(clientId: string, viewSeq: number | undefined): void {
		if (!clientId || typeof viewSeq !== "number" || !Number.isFinite(viewSeq)) return;
		const prev = this.viewers.get(clientId) ?? {};
		this.viewers.set(clientId, { ...prev, viewSeq });
	}

	/** 查询客户端最近一次携带的 `viewSeq`。 */
	viewSeqOf(clientId: string): number | undefined {
		return this.viewers.get(clientId)?.viewSeq;
	}

	/** 查询客户端当前的 Room 附着状态。 */
	viewerOf(clientId: string): RoomViewerState | undefined {
		return this.viewers.get(clientId);
	}

	/**
	 * 把某条 Pi 会话登记（或刷新）为全局 Room：
	 * - `roomId` 直接复用全局唯一的 `conversationId`（出生即不可变，跨 ClientSession 不再撞车）；
	 * - 同一归一化 `sessionFile` 全进程最多只有一个活跃 Room，冲突时复用既有 Room 而不是双写。
	 */
	registerConversation(
		ownerClientId: string,
		conv: PiHubConversation | undefined | null,
	): ConversationRoomRecord<PiRoomPayload> | undefined {
		if (!conv || typeof conv !== "object") return undefined;
		const convId = String((conv as { id?: unknown }).id ?? "").trim();
		if (!convId) return undefined;
		const origin = deriveRoomOrigin(ownerClientId, conv);
		const sessionFile = readSessionFile(conv);
		const driverSessionId = readDriverSessionId(conv);
		const cwd = typeof conv.cwd === "string" ? conv.cwd : "";
		const parentId =
			conv.isSubagent && typeof conv.parentId === "string" && conv.parentId.trim() ? conv.parentId.trim() : undefined;
		const existing = this.registry.getRoom(convId);
		if (existing) {
			try {
				this.registry.updateRoomMeta(convId, {
					origin,
					cwd,
					parentId,
					sessionFile: sessionFile ?? undefined,
					driverSessionId: driverSessionId ?? undefined,
					creatorClientId: ownerClientId,
				});
			} catch {
				// sessionFile / driverSessionId 已被其他活跃 Room 占用：保持原值，避免双写同一转录文件
			}
			existing.payload = { ownerClientId, convId };
			return existing;
		}
		// 同一转录文件已有活跃 Room：优先复用；仅当旧持有方已消失时才驱逐陈旧 Room 再登记
		const occupiedByFile = sessionFile ? this.registry.findBySessionFile(sessionFile) : undefined;
		if (occupiedByFile && occupiedByFile.meta.roomId !== convId) {
			const staleOwner = this.clients().get(occupiedByFile.payload?.ownerClientId ?? "");
			const staleConv = occupiedByFile.payload
				? readConversation(staleOwner, occupiedByFile.payload.convId)
				: undefined;
			if (!staleConv) this.registry.evictRoom(occupiedByFile.meta.roomId);
			else return occupiedByFile;
		}
		const occupiedByDriver = driverSessionId ? this.registry.findByDriverSessionId(driverSessionId) : undefined;
		if (occupiedByDriver && occupiedByDriver.meta.roomId !== convId) {
			const staleOwner = this.clients().get(occupiedByDriver.payload?.ownerClientId ?? "");
			const staleConv = occupiedByDriver.payload
				? readConversation(staleOwner, occupiedByDriver.payload.convId)
				: undefined;
			if (!staleConv) this.registry.evictRoom(occupiedByDriver.meta.roomId);
			else return occupiedByDriver;
		}
		try {
			return this.registry.createRoom({
				roomId: convId,
				engine: "pi",
				origin,
				parentId,
				creatorClientId: ownerClientId,
				defaultAttachMode: defaultAttachModeForOrigin(origin),
				cwd,
				sessionFile,
				driverSessionId,
				payload: { ownerClientId, convId },
			});
		} catch {
			return (
				this.registry.getRoom(convId) ??
				(sessionFile ? this.registry.findBySessionFile(sessionFile) : undefined) ??
				(driverSessionId ? this.registry.findByDriverSessionId(driverSessionId) : undefined)
			);
		}
	}

	/**
	 * 扫描全部在线/后台持有方，把其活跃会话登记进 Room 注册表，并清理已消失会话的陈旧 Room。
	 * 惰性调用（attach_conversation / set_room_mode 入口），避免侵入每个会话创建点。
	 */
	syncFromClients(): void {
		const clients = this.clients();
		for (const [clientId, cs] of clients) {
			for (const conv of listConversations(cs)) this.registerConversation(clientId, conv);
		}
		for (const room of this.registry.listRooms()) {
			const payload = room.payload;
			if (!payload) continue;
			const owner = clients.get(payload.ownerClientId);
			if (!readConversation(owner, payload.convId)) this.registry.evictRoom(room.meta.roomId);
		}
	}

	/**
	 * 按 `conversationId`（roomId / 会话 ID）→ `sessionFile`（归一化）→ `sessionId`（driverSessionId）
	 * 的顺序查找活跃 Room。
	 */
	findRoom(target: RoomAttachTarget): ConversationRoomRecord<PiRoomPayload> | undefined {
		const convId = String(target.conversationId ?? "").trim();
		if (convId) {
			const direct = this.registry.getRoom(convId);
			if (direct) return direct;
			const byPayload = this.registry.listRooms().find((room) => room.payload?.convId === convId);
			if (byPayload) return byPayload;
		}
		const file = String(target.sessionFile ?? "").trim();
		if (file) {
			const byFile = this.registry.findBySessionFile(file);
			if (byFile) return byFile;
		}
		const sid = String(target.sessionId ?? "").trim();
		if (sid) {
			const byDriver = this.registry.findByDriverSessionId(sid);
			if (byDriver) return byDriver;
		}
		return undefined;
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
		const room = this.registry.getRoom(roomId);
		if (!room || !clientId) return false;
		const prev = this.viewers.get(clientId) ?? {};
		const hasNewSeq = typeof viewSeq === "number" && Number.isFinite(viewSeq);
		const nextSeq = hasNewSeq ? viewSeq : (prev.viewSeq ?? 0);
		try {
			this.registry.attach(roomId, { clientId, mode, viewSeq: nextSeq, send });
		} catch {
			return false;
		}
		const savedSeq = hasNewSeq ? viewSeq : prev.viewSeq;
		this.viewers.set(clientId, {
			...prev,
			roomId,
			mode,
			...(modeSource ? { modeSource } : { modeSource: prev.roomId === roomId ? prev.modeSource : "default" }),
			...(savedSeq !== undefined ? { viewSeq: savedSeq } : {}),
		});
		return true;
	}

	/** 解除客户端在 Room 注册表中的附着（保留其最近一次 viewSeq，供后续帧淘汰使用）。 */
	detachViewer(clientId: string): void {
		const prev = this.viewers.get(clientId);
		if (prev) {
			const next: RoomViewerState = {};
			if (prev.viewSeq !== undefined) next.viewSeq = prev.viewSeq;
			this.viewers.set(clientId, next);
		}
		this.registry.detach(clientId);
	}

	/** 切换客户端在指定 Room 上的附着权限（同步订阅记录与本地 viewer 状态）；未订阅该 Room 时返回 false。 */
	setMode(
		roomId: string,
		clientId: string,
		mode: RoomAttachMode,
		modeSource: RoomAttachModeSource = "manual",
	): boolean {
		const room = this.registry.getRoom(roomId) ?? this.findRoom({ conversationId: roomId });
		if (!room) return false;
		if (!this.registry.setMode(room.meta.roomId, clientId, mode)) return false;
		const prev = this.viewers.get(clientId) ?? {};
		this.viewers.set(clientId, { ...prev, roomId: room.meta.roomId, mode, modeSource });
		return true;
	}

	/** 统计当前同屏订阅该 Room 的客户端数（订阅者 + 在线的非伪持有方，去重；含正在接收本帧的附着 viewer）。 */
	subscriberCount(room: ConversationRoomRecord<PiRoomPayload>, viewerClientId?: string): number {
		const ids = new Set<string>(room.subscribers.keys());
		const ownerId = room.payload?.ownerClientId;
		const owner = ownerId ? (this.clients().get(ownerId) as { sinkCount?: () => number } | undefined) : undefined;
		// 对齐 Universal：持有方必须仍有在线 sink，离线持有方不计入同屏订阅数
		const ownerOnline = Boolean(owner && (typeof owner.sinkCount !== "function" || owner.sinkCount() > 0));
		if (ownerId && !isPseudoClientId(ownerId) && ownerOnline) ids.add(ownerId);
		if (viewerClientId) {
			const view = this.viewers.get(viewerClientId);
			if (view?.roomId === room.meta.roomId) ids.add(viewerClientId);
		}
		return Math.max(ids.size, room.subscribers.size);
	}

	/**
	 * 为某个客户端收到的 `snapshot` / `snapshot_delta` 注入 `viewSeq` / `origin` / `readOnly` / `subscriberCount`。
	 * 非快照帧或该客户端从未附着过时原样返回。
	 */
	decorateFrame(clientId: string, msg: ServerMessage): ServerMessage {
		if (!clientId || (msg.type !== "snapshot" && msg.type !== "snapshot_delta")) return msg;
		const view = this.viewers.get(clientId);
		if (!view) return msg;
		const state = (msg as { state?: Record<string, unknown> }).state;
		if (!state) return msg;
		const patch: Record<string, unknown> = {};
		const sharedMeta = state.sharedConversation as { owner?: string; conversationId?: string } | null | undefined;
		const isSharedFrame = Boolean(sharedMeta && typeof sharedMeta === "object");
		const sharedConvId = typeof sharedMeta?.conversationId === "string" ? sharedMeta.conversationId.trim() : "";
		const stateConvId = typeof state.conversationId === "string" ? state.conversationId : "";
		const viewRoom = view.roomId ? this.registry.getRoom(view.roomId) : undefined;
		// 只有帧确实属于当前附着的 Room（或共享帧命中）时才注入新 viewSeq，
		// 否则旧会话在途帧会伪装成新视图帧，提前终结前端切换过渡。
		const belongsToViewerRoom =
			!view.roomId ||
			(stateConvId ? stateConvId === view.roomId : false) ||
			(isSharedFrame && (!sharedConvId || sharedConvId === view.roomId));
		if (typeof view.viewSeq === "number" && belongsToViewerRoom) patch.viewSeq = view.viewSeq;
		// 共享帧以附着目标 Room 为准；本地帧只认当前快照的 conversationId（未命中 Room 时不回落 viewRoom，
		// 避免只读 Room 状态泄漏到普通/历史会话）
		const room = isSharedFrame
			? (viewRoom ?? (stateConvId ? this.registry.getRoom(stateConvId) : undefined))
			: stateConvId
				? this.registry.getRoom(stateConvId)
				: viewRoom;
		if (room) {
			patch.origin = room.meta.origin;
			patch.subscriberCount = this.subscriberCount(room, clientId);
			patch.readOnly = view.roomId === room.meta.roomId ? view.mode === "ro" : false;
		}
		if (Object.keys(patch).length === 0) return msg;
		return { ...msg, state: { ...state, ...patch } } as ServerMessage;
	}

	/** 销毁注册表（清理所有宽限期定时器与索引）。 */
	dispose(): void {
		this.viewers.clear();
		this.registry.dispose();
	}
}
