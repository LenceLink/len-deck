/**
 * DSH 引擎全局会话 Room 中枢。
 *
 * 职责与 Universal 引擎的 UniversalRoomHub 对齐：
 * - 把各 `DshClientSession` 持有的活跃 `DshConversation` 登记进 `ConversationRegistry`，
 *   `roomId` 复用会话 id（出生即不可变），并索引底层 `sessionId`（driverSessionId）与 `sessionFile`；
 * - 推导 `origin`（子代理为 `subagent`，其余为 `user`）与默认附着模式（附着他人默认只读 `ro`）；
 * - 维护每个 `clientId` 当前附着的 Room / 权限模式 / 单调 `viewSeq`；
 * - 为发往前端的 `snapshot` / `snapshot_delta` 注入 `viewSeq` / `origin` / `readOnly` / `subscriberCount`，
 *   并在 `state.conversations` 存在时补齐 `roomId` / `origin` / `subscriberCount`；
 * - 将房主的流式增量与快照镜像广播给同屏订阅端（逐端装饰 Room 元数据）。
 *
 * 本模块只依赖 `ConversationRegistry` 与协议纯类型，不反向依赖 `dsh-agent-service`。
 */
import {
	ConversationRegistry,
	type ConversationRegistryOptions,
	type ConversationRoomRecord,
	type RoomAttachModeSource,
} from "../conversation-registry.js";
import { isPseudoClientId } from "../client-id-utils.js";
import type { ConversationOrigin, EngineId, RoomAttachMode, ServerMessage } from "../protocol.js";

/** DSH 引擎 Room 私有载荷：指向持有该会话内存态的客户端会话与对话 ID。 */
export interface DshRoomPayload {
	/** 持有该会话的 DshClientSession 的 clientId。 */
	ownerClientId: string;
	/** 对话 ID（与 roomId 一致，便于按会话定位）。 */
	convId: string;
}

/** 某个客户端当前的 Room 附着状态（含最近一次 viewSeq）。 */
export interface DshRoomViewerState {
	roomId?: string;
	mode?: RoomAttachMode;
	/** 当前 mode 的来源：auto-live 在对端回合结束后自动释放回默认权限。 */
	modeSource?: RoomAttachModeSource;
	viewSeq?: number;
}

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

/** 归一化路径键（仅用于按 cwd 匹配 Room；Windows 路径大小写不敏感）。 */
function normalizeCwdKey(cwd: string | undefined | null): string {
	const raw = String(cwd ?? "")
		.trim()
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/");
	if (!raw) return "";
	const noTrailing = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
	const isWindows = /^[a-zA-Z]:\//.test(noTrailing) || process.platform === "win32";
	return isWindows ? noTrailing.toLowerCase() : noTrailing;
}

export class DshRoomHub {
	/** 已包装 Room 帧装饰的订阅端 send（避免 broadcastFrame 重复装饰）。 */
	private readonly decoratedSends = new WeakSet<(msg: ServerMessage) => void>();
	/** 无活跃 Room 的 viewer 记录上限（有界清理，防止长期运行泄漏）。 */
	private static readonly MAX_VIEWERS = 512;
	/** 全局会话注册表（唯一 ID 映射 / driverSessionId 索引 / 订阅者表 / 宽限期回收）。 */
	readonly registry: ConversationRegistry<DshRoomPayload>;
	/** 每个客户端最近一次附着的 Room / 权限模式 / viewSeq。 */
	private readonly viewers = new Map<string, DshRoomViewerState>();
	private readonly sessions: () => ReadonlyMap<string, DshRoomSessionLike>;
	private readonly engine: EngineId;

	constructor(
		sessions: () => ReadonlyMap<string, DshRoomSessionLike>,
		engine: EngineId,
		options: ConversationRegistryOptions<DshRoomPayload> = {},
	) {
		this.sessions = sessions;
		this.engine = engine;
		const userOnEvict = options.onEvict;
		this.registry = new ConversationRegistry<DshRoomPayload>({
			...options,
			onEvict: (room) => {
				// Room 被驱逐时同步清掉指向它的 viewer 附着态，避免残留只读模式锁死后续会话
				for (const [clientId, view] of this.viewers) {
					if (view.roomId !== room.meta.roomId) continue;
					const next: DshRoomViewerState = {};
					if (view.viewSeq !== undefined) next.viewSeq = view.viewSeq;
					this.viewers.set(clientId, next);
				}
				userOnEvict?.(room);
			},
		});
	}

	/**
	 * 房主会话销毁/释放时清理其持有的 Room：先同步注册表（可能已转移给其他持有方），
	 * 仍归属该房主的 Room 立即驱逐，并清空所有观战端附着态。
	 */
	onOwnerDisposed(ownerClientId: string): void {
		if (!ownerClientId) return;
		this.syncFromSessions();
		for (const room of [...this.registry.listRooms()]) {
			if (room.payload?.ownerClientId !== ownerClientId) continue;
			this.registry.evictRoom(room.meta.roomId);
		}
		this.pruneViewers(true);
	}

	/** 清理无活跃 Room 的 viewer 条目：roomId 已失效的剥离，超上限时淘汰无 Room 记录。 */
	private pruneViewers(dropDetached = false): void {
		for (const [clientId, view] of this.viewers) {
			if (!view.roomId || this.registry.getRoom(view.roomId)) continue;
			if (dropDetached) {
				this.viewers.delete(clientId);
			} else {
				const next: DshRoomViewerState = {};
				if (view.viewSeq !== undefined) next.viewSeq = view.viewSeq;
				this.viewers.set(clientId, next);
			}
		}
		if (this.viewers.size <= DshRoomHub.MAX_VIEWERS) return;
		for (const [clientId, view] of this.viewers) {
			if (this.viewers.size <= DshRoomHub.MAX_VIEWERS) break;
			if (!view.roomId) this.viewers.delete(clientId);
		}
	}

	/** 彻底移除某客户端的 viewer 记录（会话销毁时调用，不再保留 viewSeq 残留）。 */
	removeViewer(clientId: string): void {
		if (!clientId) return;
		this.viewers.delete(clientId);
		this.registry.detach(clientId);
		this.pruneViewers();
	}

	/** 记录客户端最近一次携带的 viewSeq（单调取大，避免旧视图序号回退）。 */
	recordViewSeq(clientId: string, viewSeq: number | undefined): void {
		if (!clientId || typeof viewSeq !== "number" || !Number.isFinite(viewSeq)) return;
		const prev = this.viewers.get(clientId) ?? {};
		const next = prev.viewSeq === undefined ? viewSeq : Math.max(prev.viewSeq, viewSeq);
		this.viewers.set(clientId, { ...prev, viewSeq: next });
		this.pruneViewers();
	}

	/** 查询客户端最近一次携带的 viewSeq。 */
	viewSeqOf(clientId: string): number | undefined {
		return this.viewers.get(clientId)?.viewSeq;
	}

	/** 查询客户端当前的 Room 附着状态。 */
	viewerOf(clientId: string): DshRoomViewerState | undefined {
		return this.viewers.get(clientId);
	}

	/** 列出全部活跃 Room（供 listRooms 入口消费）。 */
	listRooms(): ConversationRoomRecord<DshRoomPayload>[] {
		return this.registry.listRooms();
	}

	/**
	 * 把某个活跃 DshConversation 登记（或刷新）为全局 Room：
	 * - `roomId` 复用全局唯一的会话 id；
	 * - `sessionId` 作为 driverSessionId 二级索引（冲突时复用既有活跃 Room，避免同一底层会话双写）；
	 * - 附着默认模式为只读 `ro`。
	 */
	registerConversation(
		ownerClientId: string,
		conv: DshRoomConversationLike | undefined | null,
		sessionCwd = "",
	): ConversationRoomRecord<DshRoomPayload> | undefined {
		if (!conv || typeof conv !== "object") return undefined;
		const convId = typeof conv.id === "string" ? conv.id.trim() : "";
		if (!convId) return undefined;
		const origin = deriveDshRoomOrigin(conv);
		const defaultAttachMode = defaultAttachModeForDshOrigin(origin);
		const driverSessionId = readDriverSessionId(conv);
		const cwd = readConvCwd(conv, sessionCwd);
		const parentId = origin === "subagent" ? readParentId(conv) : undefined;
		const existing = this.registry.getRoom(convId);
		if (existing) {
			try {
				this.registry.updateRoomMeta(convId, {
					origin,
					defaultAttachMode,
					cwd,
					parentId,
					sessionFile: conv.sessionFile,
					driverSessionId: driverSessionId ?? undefined,
					creatorClientId: existing.meta.creatorClientId ?? ownerClientId,
				});
			} catch (err) {
				// driverSessionId / sessionFile 已被其他活跃 Room 占用：保留原值，避免同一底层会话双写
				console.warn(`[dsh-room-hub] 更新 Room 元数据失败 (${convId}): ${(err as Error).message}`);
			}
			// 持有方切换：原持有方已不再持有，或新持有方正在本端流式生成，则更新归属
			const prevOwnerId = existing.payload?.ownerClientId;
			if (prevOwnerId !== ownerClientId) {
				const prevSession = prevOwnerId ? this.sessions().get(prevOwnerId) : undefined;
				const prevHolds = Boolean(prevSession && !prevSession.isDisposed && prevSession.findRoomConversation(convId));
				const nextSession = this.sessions().get(ownerClientId);
				const nextStreaming = Boolean(
					nextSession && !nextSession.isDisposed && nextSession.isConvStreamingLocal(convId),
				);
				if (!prevHolds || nextStreaming) {
					existing.payload = { ownerClientId, convId };
				}
			} else {
				existing.payload = { ownerClientId, convId };
			}
			return existing;
		}
		// 同一 driverSessionId 已有活跃 Room：旧持有方已消失才驱逐陈旧 Room，否则复用既有 Room
		const occupied = driverSessionId ? this.registry.findByDriverSessionId(driverSessionId) : undefined;
		if (occupied && occupied.meta.roomId !== convId) {
			const staleOwner = occupied.payload ? this.sessions().get(occupied.payload.ownerClientId) : undefined;
			const staleConv = occupied.payload ? staleOwner?.findRoomConversation(occupied.payload.convId) : undefined;
			if (!staleConv) this.registry.evictRoom(occupied.meta.roomId);
			else return occupied;
		}
		try {
			return this.registry.createRoom({
				roomId: convId,
				engine: this.engine,
				origin,
				parentId,
				creatorClientId: ownerClientId,
				defaultAttachMode,
				cwd,
				sessionFile: conv.sessionFile,
				driverSessionId,
				payload: { ownerClientId, convId },
			});
		} catch (err) {
			// 并发登记同 id：回落到已存在记录，避免抛错打断附着流程
			console.warn(`[dsh-room-hub] 创建 Room 失败 (${convId}): ${(err as Error).message}`);
			return (
				this.registry.getRoom(convId) ??
				(driverSessionId ? this.registry.findByDriverSessionId(driverSessionId) : undefined)
			);
		}
	}

	/**
	 * 扫描全部活跃会话宿主，把其内存会话登记进 Room 注册表，并清理已消失会话的陈旧 Room。
	 * 惰性调用（attachRoom / setRoomMode / hasRoom 入口），避免侵入每个会话创建点。
	 */
	syncFromSessions(): void {
		const sessions = this.sessions();
		for (const [clientId, session] of sessions) {
			if (!session || session.isDisposed) continue;
			for (const conv of session.listRoomConversations()) {
				this.registerConversation(clientId, conv, session.currentCwd);
			}
		}
		for (const room of this.registry.listRooms()) {
			const payload = room.payload;
			if (!payload) continue;
			const owner = sessions.get(payload.ownerClientId);
			const stillHeld = Boolean(owner && !owner.isDisposed && owner.findRoomConversation(payload.convId));
			if (stillHeld) continue;
			// 原持有方已消失：若其他在线会话仍持有该会话则转移归属，否则驱逐陈旧 Room
			let transferred = false;
			for (const [clientId, session] of sessions) {
				if (!session || session.isDisposed || clientId === payload.ownerClientId) continue;
				if (!session.findRoomConversation(payload.convId)) continue;
				room.payload = { ownerClientId: clientId, convId: payload.convId };
				transferred = true;
				break;
			}
			if (!transferred) this.registry.evictRoom(room.meta.roomId);
		}
	}

	/**
	 * 按 `roomId` / `conversationId` → `sessionFile` → `sessionId`（driverSessionId）→ `cwd`
	 * 的顺序查找活跃 Room。
	 */
	findRoom(target: DshRoomTarget): ConversationRoomRecord<DshRoomPayload> | undefined {
		const convId = String(target.conversationId ?? target.roomId ?? "").trim();
		if (convId) {
			const direct = this.registry.getRoom(convId);
			if (direct) return direct;
			const byPayload = this.registry.listRooms().find((room) => room.payload?.convId === convId);
			if (byPayload) return byPayload;
			const byDriver = this.registry.findByDriverSessionId(convId);
			if (byDriver) return byDriver;
		}
		const file = String(target.sessionFile ?? "").trim();
		if (file) {
			const byFile =
				this.registry.findBySessionFile(file) ??
				this.registry.getRoom(file) ??
				this.registry.listRooms().find((room) => room.meta.roomId === file || room.payload?.convId === file);
			if (byFile) return byFile;
		}
		const sid = String(target.sessionId ?? "").trim();
		if (sid) {
			const byDriver =
				this.registry.findByDriverSessionId(sid) ??
				this.registry.getRoom(sid) ??
				this.registry.listRooms().find((room) => room.payload?.convId === sid);
			if (byDriver) return byDriver;
		}
		const cwdKey = normalizeCwdKey(target.cwd);
		if (cwdKey) {
			const matched = this.registry
				.listRooms()
				.filter((room) => normalizeCwdKey(room.meta.cwd) === cwdKey)
				.sort((a, b) => {
					// 优先正在流式运行/最近活跃的 Room
					const aStreaming = this.isRoomStreaming(a) ? 1 : 0;
					const bStreaming = this.isRoomStreaming(b) ? 1 : 0;
					if (aStreaming !== bStreaming) return bStreaming - aStreaming;
					return (b.lastActiveAt || b.meta.updatedAt) - (a.lastActiveAt || a.meta.updatedAt);
				});
			if (matched.length > 0) return matched[0];
		}
		return undefined;
	}

	/** 判断 Room 当前是否正在其持有方本端流式生成。 */
	private isRoomStreaming(room: ConversationRoomRecord<DshRoomPayload>): boolean {
		const ownerId = room.payload?.ownerClientId;
		const owner = ownerId ? this.sessions().get(ownerId) : undefined;
		if (!owner || owner.isDisposed) return false;
		const convId = room.payload?.convId ?? room.meta.roomId;
		return owner.isConvStreamingLocal(convId);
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
		const room = this.registry.getRoom(roomId);
		if (!room || !clientId) return false;
		const prev = this.viewers.get(clientId) ?? {};
		const hasProvided = typeof viewSeq === "number" && Number.isFinite(viewSeq);
		// 显式传入时单调取大；未传入时在上次序号基础上递增，保证每次新附着都有新序号淘汰旧帧
		const nextSeq = hasProvided
			? prev.viewSeq === undefined
				? viewSeq
				: Math.max(prev.viewSeq, viewSeq)
			: prev.viewSeq === undefined
				? 1
				: prev.viewSeq + 1;
		try {
			this.registry.attach(roomId, { clientId, mode, viewSeq: nextSeq, send });
		} catch (err) {
			console.warn(`[dsh-room-hub] 附着 Room 失败 (${roomId}): ${(err as Error).message}`);
			return false;
		}
		this.viewers.set(clientId, {
			...prev,
			roomId,
			mode,
			...(modeSource ? { modeSource } : { modeSource: prev.roomId === roomId ? prev.modeSource : "default" }),
			viewSeq: nextSeq,
		});
		this.pruneViewers();
		return true;
	}

	/** 包装订阅端 send：统一注入 Room 帧装饰并登记，避免 broadcastFrame 二次装饰。 */
	wrapSend(clientId: string, send: (msg: ServerMessage) => void): (msg: ServerMessage) => void {
		const wrapped = (msg: ServerMessage) => {
			send(this.decorateFrame(clientId, msg));
		};
		this.decoratedSends.add(wrapped);
		return wrapped;
	}

	/** 解除客户端在 Room 注册表中的附着（保留最近 viewSeq，供后续帧淘汰使用）。 */
	detachViewer(clientId: string): void {
		if (!clientId) return;
		const prev = this.viewers.get(clientId);
		if (prev) {
			const next: DshRoomViewerState = {};
			if (prev.viewSeq !== undefined) next.viewSeq = prev.viewSeq;
			this.viewers.set(clientId, next);
		}
		this.registry.detach(clientId);
		this.pruneViewers();
	}

	/** 切换客户端在指定 Room 上的附着权限（同步订阅记录与本地 viewer 状态）。 */
	setMode(
		roomId: string,
		clientId: string,
		mode: RoomAttachMode,
		modeSource: RoomAttachModeSource = "manual",
	): boolean {
		const room = this.registry.getRoom(roomId) ?? this.findRoom({ conversationId: roomId });
		if (!room) return false;
		const changed = this.registry.setMode(room.meta.roomId, clientId, mode);
		if (!changed) return false;
		const prev = this.viewers.get(clientId) ?? {};
		this.viewers.set(clientId, { ...prev, roomId: room.meta.roomId, mode, modeSource });
		return true;
	}

	/** 仅向指定订阅者单播消息（未订阅或发送抛错返回 false）。 */
	unicast(roomId: string, clientId: string, msg: ServerMessage): boolean {
		return this.registry.unicast(roomId, clientId, msg);
	}

	/** 客户端切换会话时同步退订旧 Room（目标仍是当前附着 Room 时保持订阅）。 */
	onConversationSwitched(clientId: string, convId: string): void {
		const view = this.viewers.get(clientId);
		if (!view?.roomId) return;
		if (convId && view.roomId === convId) return;
		this.detachViewer(clientId);
	}

	/** 统计当前同屏订阅该 Room 的客户端数（订阅者 + 在线的持有方，去重）。 */
	subscriberCount(room: ConversationRoomRecord<DshRoomPayload>, viewerClientId?: string): number {
		const ids = new Set<string>(room.subscribers.keys());
		const ownerId = room.payload?.ownerClientId;
		const owner = ownerId ? this.sessions().get(ownerId) : undefined;
		if (ownerId && !isPseudoClientId(ownerId) && owner && !owner.isDisposed && owner.sinkCount() > 0) {
			ids.add(ownerId);
		}
		if (viewerClientId) {
			const view = this.viewers.get(viewerClientId);
			if (view?.roomId === room.meta.roomId) ids.add(viewerClientId);
		}
		return Math.max(ids.size, room.subscribers.size);
	}

	/**
	 * 将房主会话产生的帧（快照 / 增量 / 工具状态等）镜像广播给该 Room 的所有订阅端：
	 * 逐端注入 `viewSeq` / `origin` / `readOnly` / `subscriberCount` 后投递，单端发送失败不影响其余端。
	 * 返回成功送达的端数。
	 */
	broadcastFrame(roomId: string, msg: ServerMessage, excludeClientId?: string): number {
		const room = this.registry.getRoom(roomId);
		if (!room) return 0;
		let delivered = 0;
		for (const subscriber of room.subscribers.values()) {
			if (excludeClientId && subscriber.clientId === excludeClientId) continue;
			try {
				// 已包装的 decoratedSend 自带装饰，避免重复 decorateFrame
				const decorated = this.decoratedSends.has(subscriber.send) ? msg : this.decorateFrame(subscriber.clientId, msg);
				subscriber.send(decorated);
				delivered++;
			} catch (err) {
				// 单端发送失败（如连接已断开）不应影响其他订阅端
				console.warn(`[dsh-room-hub] 镜像帧投递失败 (${subscriber.clientId}): ${(err as Error).message}`);
			}
		}
		if (delivered > 0) room.lastActiveAt = Date.now();
		return delivered;
	}

	/**
	 * 为某个客户端收到的 `snapshot` / `snapshot_delta` 注入
	 * `viewSeq` / `origin` / `readOnly` / `subscriberCount`，并补齐 `state.conversations`。
	 */
	decorateFrame(clientId: string, msg: ServerMessage): ServerMessage {
		if (!clientId || (msg.type !== "snapshot" && msg.type !== "snapshot_delta")) return msg;
		const state = (msg as { state?: Record<string, unknown> }).state;
		if (!state) return msg;
		const view = this.viewers.get(clientId);
		const stateConvId = typeof state.conversationId === "string" ? state.conversationId.trim() : "";
		// 以当前快照的 conversationId 为准定位 Room，避免切走后沿用旧 Room 的只读态；
		// 快照缺 conversationId 时才回落到 viewer 当前附着的 Room。
		const room = stateConvId
			? this.registry.getRoom(stateConvId)
			: view?.roomId
				? this.registry.getRoom(view.roomId)
				: undefined;
		const patch: Record<string, unknown> = {};
		const sharedMeta = state.sharedConversation as { owner?: string; conversationId?: string } | null | undefined;
		const isSharedFrame = Boolean(sharedMeta && typeof sharedMeta === "object");
		const sharedConvId = typeof sharedMeta?.conversationId === "string" ? sharedMeta.conversationId.trim() : "";
		// 仅当帧确实属于当前附着的 Room（或共享帧命中）时才注入新 viewSeq，
		// 避免旧会话的在途帧被伪装成新视图帧、提前终结前端过渡。
		const belongsToViewerRoom =
			!view?.roomId ||
			(stateConvId ? stateConvId === view.roomId : false) ||
			(isSharedFrame && (!sharedConvId || sharedConvId === view.roomId));
		if (typeof view?.viewSeq === "number" && belongsToViewerRoom) patch.viewSeq = view.viewSeq;
		if (room) {
			// auto-live 临时只读：对端运行态与本帧快照双源都不再流式时，自动放回默认权限（manual/default 不受影响）
			if (view?.roomId === room.meta.roomId && view.mode === "ro" && view.modeSource === "auto-live") {
				const frameStreaming = state.isStreaming === true;
				if (!this.isRoomStreaming(room) && !frameStreaming) {
					this.setMode(room.meta.roomId, clientId, room.meta.defaultAttachMode, "default");
					view.mode = room.meta.defaultAttachMode;
					view.modeSource = "default";
				}
			}
			patch.origin = room.meta.origin;
			const attachedViewer = view?.roomId === room.meta.roomId;
			patch.readOnly = attachedViewer ? view.mode === "ro" : false;
			patch.subscriberCount = this.subscriberCount(room, clientId);
			const ownerId = room.payload?.ownerClientId;
			// 非房主观战帧统一注入 sharedConversation，保证增量帧也维持共享视图身份
			if (ownerId && ownerId !== clientId && attachedViewer && !isSharedFrame) {
				patch.sharedConversation = {
					owner: ownerId,
					conversationId: room.payload?.convId ?? room.meta.roomId,
					readOnly: view?.mode === "ro",
				};
			}
		}
		// state.conversations 存在时逐项补齐 Room 元数据（保留原字段，不覆盖已有值）
		let nextConversations: unknown = state.conversations;
		if (Array.isArray(state.conversations)) {
			nextConversations = state.conversations.map((item) => {
				if (!item || typeof item !== "object") return item;
				const record = item as Record<string, unknown>;
				const id =
					typeof record.roomId === "string" && record.roomId.trim()
						? record.roomId.trim()
						: typeof record.id === "string"
							? record.id.trim()
							: "";
				const convRoom = id ? this.registry.getRoom(id) : undefined;
				if (!convRoom) return item;
				return {
					...record,
					roomId: typeof record.roomId === "string" && record.roomId.trim() ? record.roomId : convRoom.meta.roomId,
					origin: record.origin ?? convRoom.meta.origin,
					subscriberCount:
						typeof record.subscriberCount === "number"
							? record.subscriberCount
							: this.subscriberCount(convRoom, clientId),
				};
			});
		}
		const hasConvPatch = nextConversations !== state.conversations;
		if (Object.keys(patch).length === 0 && !hasConvPatch) return msg;
		return {
			...msg,
			state: {
				...state,
				...patch,
				...(hasConvPatch ? { conversations: nextConversations } : {}),
			},
		} as ServerMessage;
	}

	/** 销毁注册表（清理所有宽限期定时器与索引）。 */
	dispose(): void {
		this.viewers.clear();
		this.registry.dispose();
	}
}
