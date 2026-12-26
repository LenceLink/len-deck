/**
 * 三引擎共享的全局会话 Room 中枢内核（Stage A / 批次 2）。
 * 基于 `ConversationRegistry` 统一维护活跃 Room、二级索引与订阅者表，通过 `RoomHubCoreAdapter`
 * 注入引擎差异、通过 `RoomHubCoreOptions` 对齐 Pi / Universal / DSH 既有语义，并内置同转录文件冲突新鲜度裁决。
 * 本模块零引擎依赖：只依赖 conversation-registry / client-id-utils / protocol / logger。
 */
import {
	ConversationRegistry,
	type ConversationRegistryOptions,
	type ConversationRoomRecord,
	type RoomAttachModeSource,
} from "../../conversation-registry.js";
import { isPseudoClientId } from "../../client-id-utils.js";
import { createLogger } from "../../logger.js";
import type { ConversationOrigin, EngineId, RoomAttachMode, ServerMessage } from "../../protocol.js";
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
/** 归一化 cwd 键（Windows 路径大小写不敏感）。 */
function normalizeCwdKey(cwd: string | undefined | null): string {
	const raw = String(cwd ?? "")
		.trim()
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/");
	if (!raw) return "";
	const noTrailing = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
	return /^[a-zA-Z]:\//.test(noTrailing) || process.platform === "win32" ? noTrailing.toLowerCase() : noTrailing;
}
function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500);
}
export class RoomHubCore<TRoomPayload extends RoomHubPayloadBase = RoomHubPayloadBase, TConv = unknown> {
	private static readonly MAX_VIEWERS = 512;
	readonly registry: ConversationRegistry<TRoomPayload>;
	private readonly viewers = new Map<string, RoomHubViewerState>();
	private readonly decoratedSends = new WeakSet<(msg: ServerMessage) => void>();
	private readonly adapter: RoomHubCoreAdapter<TRoomPayload, TConv>;
	private readonly options: RoomHubCoreOptions<TRoomPayload>;
	private readonly logger: ReturnType<typeof createLogger>;
	private readonly now: () => number;
	/** 同一 viewer 短时间内的重复 open 日志去重（Pi 附着流程会预附着再重建绑定）。 */
	private readonly lastOpenLogAt = new Map<string, { key: string; at: number }>();
	constructor(adapter: RoomHubCoreAdapter<TRoomPayload, TConv>, options: RoomHubCoreOptions<TRoomPayload> = {}) {
		this.adapter = adapter;
		this.options = options;
		this.logger = createLogger(options.logTag ?? "room-hub-core");
		this.now = options.registryOptions?.now ?? (() => Date.now());
		const userOnEvict = options.registryOptions?.onEvict;
		this.registry = new ConversationRegistry<TRoomPayload>({
			...options.registryOptions,
			onEvict: (room) => {
				// Room 被驱逐时清掉指向它的 viewer 附着态（保留 viewSeq 供后续帧淘汰），并记录共享释放
				for (const [clientId, view] of this.viewers) {
					if (view.roomId === room.meta.roomId) {
						this.logSharedReleased(clientId, room, "room_evicted");
						this.resetViewerKeepingSeq(clientId, view);
					}
				}
				userOnEvict?.(room);
			},
		});
	}
	private roomOwnerId(room: ConversationRoomRecord<TRoomPayload>): string {
		return room.payload?.ownerClientId ?? "";
	}
	private roomConvId(room: ConversationRoomRecord<TRoomPayload>): string {
		return room.payload?.convId ?? room.meta.roomId;
	}
	/** 记录一次共享释放（仅非房主 viewer 的共享附着才记录）。 */
	private logSharedReleased(clientId: string, room: ConversationRoomRecord<TRoomPayload>, reason: string): void {
		const ownerClientId = this.roomOwnerId(room);
		if (!ownerClientId || ownerClientId === clientId) return;
		this.logger.info("room_shared_released", {
			viewerClientId: clientId,
			ownerClientId,
			convId: this.roomConvId(room),
			reason,
		});
	}
	private makePayload(ownerClientId: string, convId: string): TRoomPayload {
		return { ownerClientId, convId } as TRoomPayload;
	}
	private ownerEntries(): Array<[string, unknown]> {
		return [...(this.adapter.listOwnerEntries?.() ?? this.adapter.listOwners?.() ?? [])];
	}
	private ownerOf(ownerClientId: string): unknown | undefined {
		if (!ownerClientId) return undefined;
		if (typeof this.adapter.getOwner === "function") return this.adapter.getOwner(ownerClientId);
		for (const [id, owner] of this.ownerEntries()) if (id === ownerClientId) return owner;
		return undefined;
	}
	/** 剥离 viewer 的 Room 附着态，仅保留 viewSeq 供后续旧帧淘汰。 */
	private resetViewerKeepingSeq(clientId: string, view: RoomHubViewerState): void {
		this.viewers.set(clientId, view.viewSeq !== undefined ? { viewSeq: view.viewSeq } : {});
	}
	/** 清理失效 roomId 的附着记录，超上限时淘汰无 Room 记录。 */
	pruneViewers(dropOrphanedRoomRefs = false): void {
		for (const [clientId, view] of this.viewers) {
			if (!view.roomId || this.registry.getRoom(view.roomId)) continue;
			if (dropOrphanedRoomRefs) this.viewers.delete(clientId);
			else this.resetViewerKeepingSeq(clientId, view);
		}
		if (this.viewers.size <= RoomHubCore.MAX_VIEWERS) return;
		for (const [clientId, view] of this.viewers) {
			if (this.viewers.size <= RoomHubCore.MAX_VIEWERS) break;
			if (!view.roomId) this.viewers.delete(clientId);
		}
	}
	/** 房主持有方销毁时清理其 Room（先同步以处理归属转移），并清理失效 viewer。 */
	onOwnerDisposed(ownerClientId: string): void {
		if (!ownerClientId) return;
		this.syncFromOwners();
		for (const room of [...this.registry.listRooms()]) {
			if (room.payload?.ownerClientId === ownerClientId) {
				for (const [clientId, view] of this.viewers) {
					if (view.roomId === room.meta.roomId) {
						this.logSharedReleased(clientId, room, "owner_disposed");
						this.resetViewerKeepingSeq(clientId, view);
					}
				}
				this.registry.evictRoom(room.meta.roomId);
			}
		}
		this.pruneViewers(true);
	}
	/** 彻底移除某客户端的 viewer 记录与 Room 附着。 */
	removeViewer(clientId: string): void {
		if (!clientId) return;
		this.detachViewer(clientId, "remove_viewer");
		this.viewers.delete(clientId);
		this.pruneViewers();
	}
	/** 记录客户端最近一次携带的 viewSeq（按引擎语义覆盖或单调取大）。 */
	recordViewSeq(clientId: string, viewSeq: number | undefined): void {
		if (!clientId || typeof viewSeq !== "number" || !Number.isFinite(viewSeq)) return;
		const prev = this.viewers.get(clientId) ?? {};
		const next = this.options.monotonicViewSeq
			? prev.viewSeq === undefined
				? viewSeq
				: Math.max(prev.viewSeq, viewSeq)
			: viewSeq;
		this.viewers.set(clientId, { ...prev, viewSeq: next });
		this.pruneViewers();
	}
	viewSeqOf(clientId: string): number | undefined {
		return this.viewers.get(clientId)?.viewSeq;
	}
	viewerOf(clientId: string): RoomHubViewerState | undefined {
		return this.viewers.get(clientId);
	}
	listRooms(): ConversationRoomRecord<TRoomPayload>[] {
		return this.registry.listRooms();
	}
	/**
	 * 裁决同 sessionFile / driverSessionId 冲突是否驱逐旧 Room：
	 * 旧持有方消失→驱逐；旧流式→保留；新流式→驱逐；旧离线非流式→按陈旧/新在线/新鲜度裁决；其余复用旧 Room。
	 */
	private shouldEvictOccupied(occupied: ConversationRoomRecord<TRoomPayload>, newOwner: unknown, conv: TConv): boolean {
		const staleOwnerId = occupied.payload?.ownerClientId ?? "";
		const staleOwner = staleOwnerId ? this.ownerOf(staleOwnerId) : undefined;
		const staleConv =
			staleOwnerId && staleOwner !== undefined
				? this.adapter.findOwnerConversation(staleOwner, occupied.payload?.convId ?? occupied.meta.roomId)
				: undefined;
		if (!staleConv || this.adapter.isOwnerDisposed?.(staleOwner)) return true;
		if (this.adapter.isConvStreaming(staleOwner, staleConv)) return false;
		if (this.adapter.isConvStreaming(newOwner, conv)) return true;
		const staleOld = this.adapter.isConvTranscriptStale?.(staleOwner, staleConv) ?? false;
		const staleNew = this.adapter.isConvTranscriptStale?.(newOwner, conv) ?? false;
		if (staleOld && !staleNew) return true;
		if (!staleOld && staleNew) return false;
		if (!this.adapter.isOwnerOnline(staleOwner)) {
			if (this.adapter.isOwnerOnline(newOwner)) return true;
			const oldFresh = this.adapter.getConvFreshness?.(staleOwner, staleConv) ?? {};
			const newFresh = this.adapter.getConvFreshness?.(newOwner, conv) ?? {};
			const oldCount = oldFresh.messageCount ?? 0;
			const newCount = newFresh.messageCount ?? 0;
			if (newCount > oldCount) return true;
			if (newCount === oldCount && (newFresh.updatedAt ?? 0) > (oldFresh.updatedAt ?? 0)) return true;
		}
		return false;
	}
	/** 统一裁决 sessionFile / driverSessionId 冲突：先全量判完再驱逐，避免驱逐其一后因另一方保留而白删。 */
	private resolveIndexConflicts(
		convId: string,
		meta: RoomHubConversationMeta,
		owner: unknown,
		conv: TConv,
	): ConversationRoomRecord<TRoomPayload> | undefined {
		const candidates: ConversationRoomRecord<TRoomPayload>[] = [];
		for (const occupied of [
			meta.sessionFile ? this.registry.findBySessionFile(meta.sessionFile) : undefined,
			meta.driverSessionId ? this.registry.findByDriverSessionId(meta.driverSessionId) : undefined,
		]) {
			if (!occupied || occupied.meta.roomId === convId) continue;
			if (!candidates.some((c) => c.meta.roomId === occupied.meta.roomId)) candidates.push(occupied);
		}
		for (const occupied of candidates) {
			if (!this.shouldEvictOccupied(occupied, owner, conv)) return occupied;
		}
		for (const occupied of candidates) this.registry.evictRoom(occupied.meta.roomId);
		if (candidates.length > 0) this.pruneViewers();
		return undefined;
	}
	/** 把某条引擎会话登记（或刷新）为全局 Room，并裁决同转录文件冲突。 */
	registerConversation(
		ownerClientId: string,
		conv: TConv | undefined | null,
	): ConversationRoomRecord<TRoomPayload> | undefined {
		if (!conv || typeof conv !== "object") return undefined;
		const owner = this.ownerOf(ownerClientId);
		const meta = this.adapter.extractMeta(ownerClientId, conv, owner);
		const convId = String(meta.convId ?? "").trim();
		if (!convId) return undefined;
		const existing = this.registry.getRoom(convId);
		if (existing) {
			const keptConflict = this.resolveIndexConflicts(convId, meta, owner, conv);
			try {
				this.registry.updateRoomMeta(convId, {
					origin: meta.origin,
					defaultAttachMode: meta.defaultAttachMode,
					cwd: meta.cwd,
					parentId: meta.parentId,
					...(keptConflict
						? {}
						: { sessionFile: meta.sessionFile ?? undefined, driverSessionId: meta.driverSessionId ?? undefined }),
					creatorClientId: existing.meta.creatorClientId ?? ownerClientId,
				});
			} catch (err) {
				this.logger.warn("room_hub.update_meta_failed", { roomId: convId, error: errorMessage(err) });
			}
			const prevOwnerId = existing.payload?.ownerClientId;
			if (this.options.allowTransferOnSync) {
				const prevOwner = prevOwnerId ? this.ownerOf(prevOwnerId) : undefined;
				const prevHolds = Boolean(
					prevOwnerId &&
					prevOwner !== undefined &&
					!this.adapter.isOwnerDisposed?.(prevOwner) &&
					this.adapter.findOwnerConversation(prevOwner, convId),
				);
				if (prevOwnerId === ownerClientId || !prevHolds || this.adapter.isConvStreaming(owner, conv)) {
					existing.payload = this.makePayload(ownerClientId, convId);
				}
			} else {
				existing.payload = this.makePayload(ownerClientId, convId);
			}
			return existing;
		}
		const keptConflict = this.resolveIndexConflicts(convId, meta, owner, conv);
		if (keptConflict) return keptConflict;
		try {
			return this.registry.createRoom({
				roomId: convId,
				engine: this.adapter.engine,
				origin: meta.origin,
				parentId: meta.parentId,
				creatorClientId: ownerClientId,
				defaultAttachMode: meta.defaultAttachMode,
				cwd: meta.cwd,
				sessionFile: meta.sessionFile,
				driverSessionId: meta.driverSessionId,
				payload: this.makePayload(ownerClientId, convId),
			});
		} catch (err) {
			this.logger.warn("room_hub.create_room_failed", { roomId: convId, error: errorMessage(err) });
			return (
				this.registry.getRoom(convId) ??
				(meta.sessionFile ? this.registry.findBySessionFile(meta.sessionFile) : undefined) ??
				(meta.driverSessionId ? this.registry.findByDriverSessionId(meta.driverSessionId) : undefined)
			);
		}
	}
	/** 扫描全部持有方，登记其活跃会话并清理已消失会话的陈旧 Room。 */
	syncFromOwners(): void {
		const entries = this.ownerEntries();
		for (const [clientId, owner] of entries) {
			if (!owner || this.adapter.isOwnerDisposed?.(owner)) continue;
			for (const conv of this.adapter.listOwnerConversations(owner)) this.registerConversation(clientId, conv);
		}
		let evicted = false;
		for (const room of [...this.registry.listRooms()]) {
			const payload = room.payload;
			if (!payload) continue;
			const owner = this.ownerOf(payload.ownerClientId);
			const stillHeld = Boolean(
				owner !== undefined &&
				!this.adapter.isOwnerDisposed?.(owner) &&
				this.adapter.findOwnerConversation(owner, payload.convId),
			);
			if (stillHeld) continue;
			let transferred = false;
			if (this.options.allowTransferOnSync) {
				for (const [clientId, other] of entries) {
					if (clientId === payload.ownerClientId || !other || this.adapter.isOwnerDisposed?.(other)) continue;
					if (!this.adapter.findOwnerConversation(other, payload.convId)) continue;
					room.payload = this.makePayload(clientId, payload.convId);
					transferred = true;
					break;
				}
			}
			if (!transferred) {
				this.registry.evictRoom(room.meta.roomId);
				evicted = true;
			}
		}
		if (evicted) this.pruneViewers();
	}
	private isRoomStreaming(room: ConversationRoomRecord<TRoomPayload>): boolean {
		const ownerId = room.payload?.ownerClientId;
		const owner = ownerId ? this.ownerOf(ownerId) : undefined;
		if (owner === undefined || this.adapter.isOwnerDisposed?.(owner)) return false;
		const conv = this.adapter.findOwnerConversation(owner, room.payload?.convId ?? room.meta.roomId);
		return conv ? this.adapter.isConvStreaming(owner, conv) : false;
	}
	/** 按 conversationId / roomId → sessionFile → sessionId（→ cwd）查找活跃 Room。 */
	findRoom(target: RoomHubTarget): ConversationRoomRecord<TRoomPayload> | undefined {
		const byId = (key: string) =>
			this.registry.getRoom(key) ?? this.registry.listRooms().find((room) => room.payload?.convId === key);
		const convId = String(target.conversationId ?? target.roomId ?? "").trim();
		if (convId) {
			const hit =
				byId(convId) ?? (this.options.allowCwdFallback ? this.registry.findByDriverSessionId(convId) : undefined);
			if (hit) return hit;
		}
		const file = String(target.sessionFile ?? "").trim();
		if (file) {
			const hit = this.registry.findBySessionFile(file) ?? (this.options.allowCwdFallback ? byId(file) : undefined);
			if (hit) return hit;
		}
		const sid = String(target.sessionId ?? "").trim();
		if (sid) {
			const hit = this.registry.findByDriverSessionId(sid) ?? (this.options.allowCwdFallback ? byId(sid) : undefined);
			if (hit) return hit;
		}
		const cwdKey = this.options.allowCwdFallback ? normalizeCwdKey(target.cwd) : "";
		if (cwdKey) {
			const matched = this.registry
				.listRooms()
				.filter((room) => normalizeCwdKey(room.meta.cwd) === cwdKey)
				.sort((a, b) => {
					const diff = (this.isRoomStreaming(b) ? 1 : 0) - (this.isRoomStreaming(a) ? 1 : 0);
					return diff !== 0 ? diff : (b.lastActiveAt || b.meta.updatedAt) - (a.lastActiveAt || a.meta.updatedAt);
				});
			if (matched.length > 0) return matched[0];
		}
		return undefined;
	}
	/** 把客户端附着到指定 Room（记录模式、来源与 viewSeq）。 */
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
		if (prev.roomId && prev.roomId !== roomId) {
			const oldRoom = this.registry.getRoom(prev.roomId);
			if (oldRoom) this.logSharedReleased(clientId, oldRoom, "reattach");
		}
		const providedSeq = typeof viewSeq === "number" && Number.isFinite(viewSeq) ? viewSeq : undefined;
		let nextSeq: number;
		let savedSeq: number | undefined;
		if (providedSeq !== undefined) {
			nextSeq =
				this.options.monotonicViewSeq && prev.viewSeq !== undefined ? Math.max(prev.viewSeq, providedSeq) : providedSeq;
			savedSeq = nextSeq;
		} else if (this.options.autoIncrementViewSeqOnAttach) {
			nextSeq = prev.viewSeq === undefined ? 1 : prev.viewSeq + 1;
			savedSeq = nextSeq;
		} else {
			nextSeq = prev.viewSeq ?? 0;
			savedSeq = prev.viewSeq;
		}
		const nextModeSource = modeSource ?? (prev.roomId === roomId ? prev.modeSource : "default");
		try {
			this.registry.attach(roomId, { clientId, mode, viewSeq: nextSeq, send });
		} catch (err) {
			this.logger.warn("room_hub.attach_viewer_failed", { roomId, clientId, error: errorMessage(err) });
			return false;
		}
		this.viewers.set(clientId, {
			...prev,
			roomId,
			mode,
			modeSource: nextModeSource,
			...(savedSeq !== undefined ? { viewSeq: savedSeq } : {}),
		});
		this.pruneViewers();
		const ownerClientId = this.roomOwnerId(room);
		if (ownerClientId && ownerClientId !== clientId) {
			const key = `${room.meta.roomId}|${mode}|${nextModeSource}|${ownerClientId}`;
			const now = this.now();
			const last = this.lastOpenLogAt.get(clientId);
			if (!last || last.key !== key || now - last.at >= 1000) {
				this.lastOpenLogAt.set(clientId, { key, at: now });
				if (this.lastOpenLogAt.size > 1024) {
					for (const [id, rec] of this.lastOpenLogAt) {
						if (now - rec.at >= 1000) this.lastOpenLogAt.delete(id);
					}
				}
				this.logger.info("room_shared_open", {
					viewerClientId: clientId,
					ownerClientId,
					convId: this.roomConvId(room),
					mode,
					modeSource: nextModeSource,
				});
			}
		}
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
	/** 解除客户端附着（保留最近 viewSeq）。 */
	detachViewer(clientId: string, reason = "detach"): void {
		if (!clientId) return;
		const prev = this.viewers.get(clientId);
		const room = prev?.roomId ? this.registry.getRoom(prev.roomId) : undefined;
		if (prev) this.resetViewerKeepingSeq(clientId, prev);
		if (room) this.logSharedReleased(clientId, room, reason);
		this.registry.detach(clientId);
		this.pruneViewers();
	}
	/** 切换客户端在指定 Room 上的附着权限；未订阅时返回 false。 */
	setMode(
		roomId: string,
		clientId: string,
		mode: RoomAttachMode,
		modeSource: RoomAttachModeSource = "manual",
	): boolean {
		const room = this.registry.getRoom(roomId) ?? this.findRoom({ conversationId: roomId });
		const convId = room ? this.roomConvId(room) : roomId;
		const prev = this.viewers.get(clientId) ?? {};
		const prevSubscriber = room?.subscribers.get(clientId);
		const from = prev.mode ?? prevSubscriber?.mode ?? "";
		if (!room || !this.registry.setMode(room.meta.roomId, clientId, mode)) {
			// manual 失败由 ws 分发层记录，避免同一失败双打；内部自动回落失败在此记录
			if (modeSource !== "manual") {
				this.logger.warn("room_mode_switch_failed", {
					viewerClientId: clientId,
					convId,
					roomId: room?.meta.roomId ?? roomId,
					from,
					to: mode,
					source: modeSource,
				});
			}
			return false;
		}
		this.viewers.set(clientId, { ...prev, roomId: room.meta.roomId, mode, modeSource });
		this.logger.info("room_mode_switched", {
			viewerClientId: clientId,
			convId,
			from,
			to: mode,
			source: modeSource,
		});
		return true;
	}
	unicast(roomId: string, clientId: string, msg: ServerMessage): boolean {
		return this.registry.unicast(roomId, clientId, msg);
	}
	/** 客户端切换会话时同步退订旧 Room（目标仍是当前附着 Room 时保持订阅）。 */
	onConversationSwitched(clientId: string, convId: string): void {
		const view = this.viewers.get(clientId);
		if (!view?.roomId || (convId && view.roomId === convId)) return;
		this.detachViewer(clientId, "conversation_switched");
	}
	/** 统计同屏订阅者数（订阅者 + 在线的非伪持有方，去重）。 */
	subscriberCount(room: ConversationRoomRecord<TRoomPayload>, viewerClientId?: string): number {
		const ids = new Set<string>(room.subscribers.keys());
		const ownerId = room.payload?.ownerClientId;
		if (ownerId && !isPseudoClientId(ownerId)) {
			const owner = this.ownerOf(ownerId);
			if (owner !== undefined && !this.adapter.isOwnerDisposed?.(owner) && this.adapter.isOwnerOnline(owner)) {
				ids.add(ownerId);
			}
		}
		if (viewerClientId && this.viewers.get(viewerClientId)?.roomId === room.meta.roomId) {
			ids.add(viewerClientId);
		}
		return Math.max(ids.size, room.subscribers.size);
	}
	/** 将房主会话帧镜像广播给所有订阅端（逐端装饰，单端失败不影响其余端）。 */
	broadcastFrame(roomId: string, msg: ServerMessage, excludeClientId?: string): number {
		const room = this.registry.getRoom(roomId);
		if (!room) return 0;
		let delivered = 0;
		for (const subscriber of room.subscribers.values()) {
			if (excludeClientId && subscriber.clientId === excludeClientId) continue;
			try {
				const decorated = this.decoratedSends.has(subscriber.send) ? msg : this.decorateFrame(subscriber.clientId, msg);
				subscriber.send(decorated);
				delivered++;
			} catch (err) {
				this.logger.warn("room_hub.broadcast_failed", {
					roomId,
					clientId: subscriber.clientId,
					error: errorMessage(err),
				});
			}
		}
		if (delivered > 0) room.lastActiveAt = this.now();
		return delivered;
	}
	/** 为快照/增量帧注入 viewSeq / origin / readOnly / subscriberCount（按选项补齐列表与共享身份）。 */
	decorateFrame(clientId: string, msg: ServerMessage): ServerMessage {
		if (!clientId || (msg.type !== "snapshot" && msg.type !== "snapshot_delta")) return msg;
		const view = this.viewers.get(clientId);
		if (!view && this.options.requireViewerForDecoration) return msg;
		const state = (msg as { state?: Record<string, unknown> }).state;
		if (!state) return msg;
		const patch: Record<string, unknown> = {};
		const sharedMeta = state.sharedConversation as { owner?: string; conversationId?: string } | null | undefined;
		const isSharedFrame = Boolean(sharedMeta && typeof sharedMeta === "object");
		const sharedConvId = typeof sharedMeta?.conversationId === "string" ? sharedMeta.conversationId.trim() : "";
		const stateConvId = typeof state.conversationId === "string" ? state.conversationId.trim() : "";
		const viewRoom = view?.roomId ? this.registry.getRoom(view.roomId) : undefined;
		// 只有帧属于当前附着 Room（或共享帧命中）才注入新 viewSeq，避免旧帧提前终结前端过渡
		const belongsToViewerRoom =
			!view?.roomId ||
			(stateConvId ? stateConvId === view.roomId : false) ||
			(isSharedFrame && (!sharedConvId || sharedConvId === view.roomId));
		if (typeof view?.viewSeq === "number" && belongsToViewerRoom) patch.viewSeq = view.viewSeq;
		// 共享帧按引擎语义决定优先取附着 Room 还是当前快照 Room；本地帧未命中时不回落 viewRoom
		const room =
			this.options.preferViewRoomForSharedFrame && isSharedFrame
				? (viewRoom ?? (stateConvId ? this.registry.getRoom(stateConvId) : undefined))
				: stateConvId
					? this.registry.getRoom(stateConvId)
					: viewRoom;
		if (room) {
			// auto-live 临时只读：对端运行态与本帧快照都不再流式时自动回落默认权限
			if (
				this.options.autoReleaseLiveReadOnly &&
				view?.roomId === room.meta.roomId &&
				view.mode === "ro" &&
				view.modeSource === "auto-live" &&
				state.isStreaming !== true &&
				!this.isRoomStreaming(room)
			) {
				this.setMode(room.meta.roomId, clientId, room.meta.defaultAttachMode, "default");
				view.mode = room.meta.defaultAttachMode;
				view.modeSource = "default";
			}
			patch.origin = room.meta.origin;
			const attachedViewer = view?.roomId === room.meta.roomId;
			patch.readOnly = attachedViewer ? view.mode === "ro" : false;
			patch.subscriberCount = this.subscriberCount(room, clientId);
			const ownerId = room.payload?.ownerClientId;
			if (
				this.options.injectSharedMetaForViewer &&
				ownerId &&
				ownerId !== clientId &&
				attachedViewer &&
				!isSharedFrame
			) {
				patch.sharedConversation = {
					owner: ownerId,
					conversationId: room.payload?.convId ?? room.meta.roomId,
					readOnly: view?.mode === "ro",
				};
			}
		}
		// state.conversations 存在时逐项补齐 Room 元数据（保留原字段）
		let nextConversations: unknown = state.conversations;
		if (this.options.decorateConversations && Array.isArray(state.conversations)) {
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
			state: { ...state, ...patch, ...(hasConvPatch ? { conversations: nextConversations } : {}) },
		} as ServerMessage;
	}
	dispose(): void {
		this.viewers.clear();
		this.lastOpenLogAt.clear();
		this.registry.dispose();
	}
}
