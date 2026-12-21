/**
 * Universal 引擎（agy / agy-acp / agy-quick / claude / codex / codebuddy-acp）全局会话 Room 中枢。
 *
 * 职责：
 * - 把各 `UniversalSession` 持有的活跃 `UniversalConversation`（含 `/subagent` 子代理）登记进
 *   `ConversationRegistry`，`roomId` 直接复用会话 id（出生即不可变），并索引 `driverSessionId`；
 * - 按来源推导 `origin`（有 `subagentParentId` / `isSubagent` 为 `subagent`，否则 `user`）与默认附着模式
 *   （`subagent` 默认只读 `ro`，其余默认 `rw`）；
 * - 维护每个 `clientId` 当前附着的 Room / 权限模式 / 单调 `viewSeq`；
 * - 为发往前端的 `snapshot` / `snapshot_delta` 注入 `viewSeq` / `origin` / `readOnly` / `subscriberCount`，
 *   并在 `state.conversations` 存在时补齐 `roomId` / `origin` / `subscriberCount`（不破坏原有字段）。
 *
 * 本模块只依赖 `ConversationRegistry` 与协议纯类型，不反向依赖 `universal-service` / `index`。
 */
import {
	ConversationRegistry,
	type ConversationRegistryOptions,
	type ConversationRoomRecord,
	type RoomAttachModeSource,
} from "../conversation-registry.js";
import { isPseudoClientId } from "../client-id-utils.js";
import type { ConversationOrigin, EngineId, RoomAttachMode, ServerMessage } from "../protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import { createLogger } from "../logger.js";

const roomHubLog = createLogger("universal-room-hub");

/** Universal 引擎 Room 私有载荷：指向持有该会话内存态的客户端会话与对话 ID。 */
export interface UniversalRoomPayload {
	/** 持有该会话的 UniversalSession 的 clientId。 */
	ownerClientId: string;
	/** 对话 ID（与 roomId 一致，便于按会话定位）。 */
	convId: string;
}

/** 某个客户端当前的 Room 附着状态（含最近一次 viewSeq）。 */
export interface UniversalRoomViewerState {
	roomId?: string;
	mode?: RoomAttachMode;
	/** 当前 mode 的来源：auto-live 在对端回合结束后自动释放回默认权限。 */
	modeSource?: RoomAttachModeSource;
	viewSeq?: number;
}

/** 附着目标入参（兼容 roomId / conversationId / sessionFile / sessionId / cwd 多种定位）。 */
export interface UniversalRoomTarget {
	conversationId?: string;
	roomId?: string;
	sessionFile?: string;
	sessionId?: string;
	cwd?: string;
	mode?: RoomAttachMode;
	viewSeq?: number;
}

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

export class UniversalRoomHub {
	/** 全局会话注册表（唯一 ID 映射 / driverSessionId 索引 / 订阅者表 / 宽限期回收）。 */
	readonly registry: ConversationRegistry<UniversalRoomPayload>;
	/** 每个客户端最近一次附着的 Room / 权限模式 / viewSeq。 */
	private readonly viewers = new Map<string, UniversalRoomViewerState>();
	private readonly sessions: () => ReadonlyMap<string, UniversalRoomSessionLike>;
	private readonly engine: EngineId;

	constructor(
		sessions: () => ReadonlyMap<string, UniversalRoomSessionLike>,
		engine: EngineId,
		options: ConversationRegistryOptions<UniversalRoomPayload> = {},
	) {
		this.sessions = sessions;
		this.engine = engine;
		this.registry = new ConversationRegistry<UniversalRoomPayload>(options);
	}

	/** 记录客户端最近一次携带的 viewSeq（单调取大，避免旧视图序号回退）。 */
	recordViewSeq(clientId: string, viewSeq: number | undefined): void {
		if (!clientId || typeof viewSeq !== "number" || !Number.isFinite(viewSeq)) return;
		const prev = this.viewers.get(clientId) ?? {};
		const next = prev.viewSeq === undefined ? viewSeq : Math.max(prev.viewSeq, viewSeq);
		this.viewers.set(clientId, { ...prev, viewSeq: next });
	}

	/** 查询客户端最近一次携带的 viewSeq。 */
	viewSeqOf(clientId: string): number | undefined {
		return this.viewers.get(clientId)?.viewSeq;
	}

	/** 查询客户端当前的 Room 附着状态。 */
	viewerOf(clientId: string): UniversalRoomViewerState | undefined {
		return this.viewers.get(clientId);
	}

	/**
	 * 把某个活跃 UniversalConversation 登记（或刷新）为全局 Room：
	 * - `roomId` 直接复用全局唯一的会话 id（出生即不可变）；
	 * - `driverSessionId` 作为二级索引（冲突时复用既有活跃 Room，避免同一底层会话双写）；
	 * - 子代理默认附着模式为 `ro`，其余 `rw`。
	 */
	registerConversation(
		ownerClientId: string,
		conv: UniversalConversation | undefined | null,
		sessionCwd = "",
	): ConversationRoomRecord<UniversalRoomPayload> | undefined {
		if (!conv || typeof conv !== "object") return undefined;
		const convId = String((conv as { id?: unknown }).id ?? "").trim();
		if (!convId) return undefined;
		const origin = deriveUniversalRoomOrigin(conv);
		const defaultAttachMode = defaultAttachModeForUniversalOrigin(origin);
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
					driverSessionId: driverSessionId ?? undefined,
					creatorClientId: existing.meta.creatorClientId ?? ownerClientId,
				});
			} catch (error) {
				// driverSessionId 已被其他活跃 Room 占用：保留原值，避免同一底层会话双写
				roomHubLog.warn("room_hub.update_meta_failed", {
					roomId: convId,
					driverSessionId: driverSessionId ?? undefined,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			// 持有方切换：若原持有方已不再持有该会话，或新持有方正在本端流式生成，则更新归属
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
				driverSessionId,
				payload: { ownerClientId, convId },
			});
		} catch (error) {
			roomHubLog.warn("room_hub.create_room_failed", {
				roomId: convId,
				driverSessionId: driverSessionId ?? undefined,
				error: error instanceof Error ? error.message : String(error),
			});
			return (
				this.registry.getRoom(convId) ??
				(driverSessionId ? this.registry.findByDriverSessionId(driverSessionId) : undefined)
			);
		}
	}

	/**
	 * 扫描全部活跃会话宿主，把其内存会话登记进 Room 注册表，并清理已消失会话的陈旧 Room。
	 * 惰性调用（attach_conversation / set_room_mode / hasRoom 入口），避免侵入每个会话创建点。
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
	findRoom(target: UniversalRoomTarget): ConversationRoomRecord<UniversalRoomPayload> | undefined {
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
	private isRoomStreaming(room: ConversationRoomRecord<UniversalRoomPayload>): boolean {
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
		} catch (error) {
			roomHubLog.warn("room_hub.attach_viewer_failed", {
				roomId,
				clientId,
				mode,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
		this.viewers.set(clientId, {
			...prev,
			roomId,
			mode,
			...(modeSource ? { modeSource } : { modeSource: prev.roomId === roomId ? prev.modeSource : "default" }),
			viewSeq: nextSeq,
		});
		return true;
	}

	/** 解除客户端在 Room 注册表中的附着（保留最近 viewSeq，供后续帧淘汰使用）。 */
	detachViewer(clientId: string): void {
		if (!clientId) return;
		const prev = this.viewers.get(clientId);
		if (prev) {
			const next: UniversalRoomViewerState = {};
			if (prev.viewSeq !== undefined) next.viewSeq = prev.viewSeq;
			this.viewers.set(clientId, next);
		}
		this.registry.detach(clientId);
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
	subscriberCount(room: ConversationRoomRecord<UniversalRoomPayload>, viewerClientId?: string): number {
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
			patch.readOnly = view?.roomId === room.meta.roomId ? view.mode === "ro" : false;
			patch.subscriberCount = this.subscriberCount(room, clientId);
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
