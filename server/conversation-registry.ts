/**
 * 全局会话注册表（ConversationRegistry，Room / View 分离模型的阶段 0 骨架）。
 *
 * 职责：
 * - 维护永久不可变的全局 `roomId` 与 `sessionFile` / `driverSessionId` 二级索引（防双写）；
 * - 维护每个 Room 的订阅者表（含 `rw` / `ro` 附着权限与 `viewSeq`）与活跃租约（租约期间永不回收）；
 * - 在「无订阅者且无租约」时进入宽限期回收，并叠加 `maxIdleRooms` 的 LRU 驱逐上限；
 * - 提供 Room 广播与单播（单订阅者发送抛错不中断其余端）。
 *
 * 本模块零反向依赖 `agent-service` / `index`，只依赖纯类型协议与 Node 标准库，
 * 便于后续被各引擎（pi / universal / dsh）复用与单测隔离。
 */
import { randomUUID } from "node:crypto";
import type { ConversationOrigin, EngineId, RoomAttachMode, ServerMessage } from "./protocol.js";

/** 单个全局会话（Room）的元数据；`roomId` 出生即永久不可变，外部索引字段可更新。 */
export interface ConversationRoomMeta {
	/** 永久稳定的全局会话 ID（新建即生成，如 `conv_<uuid>`；历史加载可按 sessionFile 确定性映射）。 */
	roomId: string;
	/** 该会话所属的推理引擎。 */
	engine: EngineId;
	/** 会话来源：user / subagent / delegate / scheduler / bot。 */
	origin: ConversationOrigin;
	/** 仅 `origin === "subagent"` 时存在，指向父 Room 的全局 `roomId`。 */
	parentId?: string;
	/** 创建方 clientId（仅审计与展示，不参与路由或所有权判定）。 */
	creatorClientId?: string;
	/** 默认附着权限：delegate / scheduler 默认 `"ro"`，user / subagent 默认 `"rw"`。 */
	defaultAttachMode: RoomAttachMode;
	/** 该会话的工作目录（文件树 / SCM 随 Room 的 cwd 展示，与客户端 workspaceCwd 分离）。 */
	cwd: string;
	/** 会话转录文件路径（二级索引键之一，同一磁盘转录文件全进程最多只有一个活跃 Room）。 */
	sessionFile?: string;
	/** 底层驱动会话 ID（如 `agy-<uuid>`，二级索引键之一）。 */
	driverSessionId?: string;
	/** 空白草稿仅对发起端可见；首条消息落账后由 `markPublished` 清除。 */
	draftOnlyForClientId?: string;
	createdAt: number;
	updatedAt: number;
}

/** 附着权限模式的来源：auto-live = 因对端流式自动只读，manual = 用户显式指定/切换，default = 沿用 Room 默认。 */
export type RoomAttachModeSource = "auto-live" | "manual" | "default";

/** 统一裁定附着权限与来源（Pi 与 Universal 共用单源）。 */
export function resolveRoomAttachMode(input: {
	targetMode?: RoomAttachMode;
	prevRoomId?: string;
	prevMode?: RoomAttachMode;
	prevModeSource?: RoomAttachModeSource;
	roomId: string;
	defaultAttachMode: RoomAttachMode;
	peerLive: boolean;
	/** 房主本人访问自己持有的会话时默认可写；仅附着他人会话才默认只读观战。 */
	isOwner?: boolean;
}): { mode: RoomAttachMode; modeSource: RoomAttachModeSource } {
	if (input.targetMode) return { mode: input.targetMode, modeSource: "manual" };
	// 同一 Room 且为用户手动选择的模式时始终沿用；对端流式结束后的 auto-live 临时只读允许回落默认权限。
	if (
		input.prevRoomId === input.roomId &&
		input.prevMode &&
		(input.prevModeSource === "manual" || (input.prevModeSource === undefined && input.prevMode === "rw"))
	) {
		return { mode: input.prevMode, modeSource: "manual" };
	}
	if (input.isOwner) return { mode: "rw", modeSource: "default" };
	if (input.peerLive) return { mode: "ro", modeSource: "auto-live" };
	return { mode: input.defaultAttachMode, modeSource: "default" };
}

/** 某个客户端对 Room 的附着订阅记录。 */
export interface RoomSubscriber {
	/** 订阅方客户端 ID。 */
	clientId: string;
	/** 该客户端当前的附着权限：`"rw"` 可写可控流，`"ro"` 只读观战。 */
	mode: RoomAttachMode;
	/** 视图附着序号（单调递增）：服务端在快照/增量中回传，前端据此淘汰旧视图在途帧。 */
	viewSeq: number;
	/** 向该客户端发送协议消息的通道（由连接层注入）。 */
	send: (msg: ServerMessage) => void;
	/** 附着时间戳（ms）。 */
	attachedAt: number;
}

/** 一个活跃的全局会话（Room）记录。 */
export interface ConversationRoomRecord<TPayload = unknown> {
	/** 元数据（roomId 永久不可变）。 */
	meta: ConversationRoomMeta;
	/** 引擎侧挂载的私有载荷（由接入方自行定义类型，注册表不解析其内容）。 */
	payload?: TPayload;
	/** 当前订阅该 Room 的客户端（按 clientId 唯一）。 */
	subscribers: Map<string, RoomSubscriber>;
	/** 活跃租约集合：流式运行 / 未结束子代理 / delegate / scheduler / Bot / 未决审批或提问等。 */
	leases: Set<string>;
	/** 空闲宽限期回收定时器（仅无订阅且无租约时存在）。 */
	idleTimer?: ReturnType<typeof setTimeout>;
	/** 最近一次活动时间（ms），用于 `maxIdleRooms` LRU 驱逐排序。 */
	lastActiveAt: number;
}

/** 创建 Room 的输入参数。 */
export interface CreateConversationRoomInput<TPayload = unknown> {
	/** 可选：显式指定 `roomId`（必须全局唯一）；缺省自动生成 `conv_<uuid>`。 */
	roomId?: string;
	engine: EngineId;
	origin: ConversationOrigin;
	parentId?: string;
	creatorClientId?: string;
	/** 可选：缺省按 `origin` 推导（delegate / scheduler → `"ro"`，其余 → `"rw"`）。 */
	defaultAttachMode?: RoomAttachMode;
	cwd: string;
	sessionFile?: string;
	driverSessionId?: string;
	/** 空白草稿仅对发起端可见的 clientId；不传表示已公开可见。 */
	draftOnlyForClientId?: string;
	/** 引擎侧私有载荷。 */
	payload?: TPayload;
}

/** 附着订阅的输入参数（`attachedAt` 缺省由注册表按 `now()` 补齐）。 */
export type AttachSubscriberInput = Omit<RoomSubscriber, "attachedAt"> & { attachedAt?: number };

/** `ConversationRegistry` 构造选项。 */
export interface ConversationRegistryOptions<TPayload = unknown> {
	/** 空闲宽限期（ms），默认 3 分钟（180_000，远小于 6h 定时器分片阈值）。 */
	gracePeriodMs?: number;
	/** 空闲 Room 上限（LRU 驱逐），默认 64；仅驱逐无订阅且无租约的 Room。 */
	maxIdleRooms?: number;
	/** Room 被驱逐/销毁时的回调（供接入方清理引擎侧资源）。 */
	onEvict?: (room: ConversationRoomRecord<TPayload>) => void;
	/** 时钟注入（默认 `Date.now`，便于单测与假定时器配合）。 */
	now?: () => number;
}

/** 默认空闲宽限期：3 分钟。 */
export const DEFAULT_ROOM_GRACE_PERIOD_MS = 180_000;
/** 默认空闲 Room 上限。 */
export const DEFAULT_MAX_IDLE_ROOMS = 64;

/**
 * 归一化 `sessionFile` 二级索引键：
 * trim + 反斜杠转 `/` + 合并重复斜杠 + 去尾斜杠 + Windows 盘符路径 / win32 平台小写折叠。
 * 对齐项目路径归一化约定（Windows 路径大小写不敏感），避免同一转录文件因写法不同被当成两个 Room。
 */
export function normalizeSessionFileKey(sessionFile: string | undefined | null): string {
	const raw = String(sessionFile ?? "").trim();
	if (!raw) return "";
	const slashed = raw.replace(/\\/g, "/").replace(/\/+/g, "/");
	const noTrailing = slashed.length > 1 ? slashed.replace(/\/+$/, "") : slashed;
	const isWindowsPath = /^[a-zA-Z]:\//.test(noTrailing) || process.platform === "win32";
	return isWindowsPath ? noTrailing.toLowerCase() : noTrailing;
}

/** 归一化 `driverSessionId` 二级索引键（仅 trim；ID 本身大小写敏感）。 */
function normalizeDriverSessionIdKey(driverSessionId: string | undefined | null): string {
	return String(driverSessionId ?? "").trim();
}

/** 按来源推导默认附着权限：附着他人会话默认只读观战，房主及手动切换可写入。 */
function defaultAttachModeForOrigin(_origin: ConversationOrigin): RoomAttachMode {
	return "ro";
}

/** 全局会话注册表：Room 的唯一 ID 映射、订阅者表、租约与宽限期回收调度。 */
export class ConversationRegistry<TPayload = unknown> {
	/** 所有活跃 Room（按 roomId 索引，Map 迭代顺序即创建顺序，用于 LRU 稳定性）。 */
	private readonly rooms = new Map<string, ConversationRoomRecord<TPayload>>();
	/** `sessionFile`（归一化后）→ `roomId` 二级索引。 */
	private readonly sessionFileIndex = new Map<string, string>();
	/** `driverSessionId`（归一化后）→ `roomId` 二级索引。 */
	private readonly driverSessionIdIndex = new Map<string, string>();
	/** 客户端 → 当前附着的 `roomId`（一个客户端同时只附着在一个 Room）。 */
	private readonly clientAttachments = new Map<string, string>();
	private readonly gracePeriodMs: number;
	private readonly maxIdleRooms: number;
	private readonly onEvict?: (room: ConversationRoomRecord<TPayload>) => void;
	private readonly now: () => number;

	constructor(options: ConversationRegistryOptions<TPayload> = {}) {
		this.gracePeriodMs = Math.max(0, options.gracePeriodMs ?? DEFAULT_ROOM_GRACE_PERIOD_MS);
		this.maxIdleRooms = Math.max(1, options.maxIdleRooms ?? DEFAULT_MAX_IDLE_ROOMS);
		this.onEvict = options.onEvict;
		this.now = options.now ?? (() => Date.now());
	}

	/** 刷新 Room 最近活跃时间（LRU 排序依据）。 */
	private touch(room: ConversationRoomRecord<TPayload>): void {
		room.lastActiveAt = this.now();
	}

	/** 取消 Room 的空闲回收定时器（有订阅者或租约时调用）。 */
	private cancelIdleTimer(room: ConversationRoomRecord<TPayload>): void {
		if (!room.idleTimer) return;
		clearTimeout(room.idleTimer);
		room.idleTimer = undefined;
	}

	/** 写入 `sessionFile` 二级索引（冲突时抛错，绝不静默覆盖）。 */
	private bindSessionFileIndex(roomId: string, sessionFile: string | undefined): void {
		const key = normalizeSessionFileKey(sessionFile);
		if (!key) return;
		const occupied = this.sessionFileIndex.get(key);
		if (occupied && occupied !== roomId) {
			throw new Error(`sessionFile 已被其他活跃会话占用（roomId=${occupied}）：${sessionFile}`);
		}
		this.sessionFileIndex.set(key, roomId);
	}

	/** 写入 `driverSessionId` 二级索引（冲突时抛错，绝不静默覆盖）。 */
	private bindDriverSessionIdIndex(roomId: string, driverSessionId: string | undefined): void {
		const key = normalizeDriverSessionIdKey(driverSessionId);
		if (!key) return;
		const occupied = this.driverSessionIdIndex.get(key);
		if (occupied && occupied !== roomId) {
			throw new Error(`driverSessionId 已被其他活跃会话占用（roomId=${occupied}）：${driverSessionId}`);
		}
		this.driverSessionIdIndex.set(key, roomId);
	}

	/** 从二级索引中移除指向指定 Room 的键（仅当索引确实指向该 Room 时才删除）。 */
	private unbindIndexes(room: ConversationRoomRecord<TPayload>): void {
		const fileKey = normalizeSessionFileKey(room.meta.sessionFile);
		if (fileKey && this.sessionFileIndex.get(fileKey) === room.meta.roomId) {
			this.sessionFileIndex.delete(fileKey);
		}
		const driverKey = normalizeDriverSessionIdKey(room.meta.driverSessionId);
		if (driverKey && this.driverSessionIdIndex.get(driverKey) === room.meta.roomId) {
			this.driverSessionIdIndex.delete(driverKey);
		}
	}

	/**
	 * 创建一个新的 Room：`roomId` 出生即永久不可变（显式指定时校验唯一），
	 * 同时建立 `sessionFile` / `driverSessionId` 二级索引（冲突直接抛错）。
	 */
	createRoom(input: CreateConversationRoomInput<TPayload>): ConversationRoomRecord<TPayload> {
		const now = this.now();
		const roomId = input.roomId?.trim() || `conv_${randomUUID()}`;
		if (this.rooms.has(roomId)) {
			throw new Error(`roomId 已存在：${roomId}`);
		}
		// 先校验索引冲突，再落库，避免半成品 Room 残留
		const fileKey = normalizeSessionFileKey(input.sessionFile);
		if (fileKey) {
			const occupied = this.sessionFileIndex.get(fileKey);
			if (occupied) throw new Error(`sessionFile 已被其他活跃会话占用（roomId=${occupied}）：${input.sessionFile}`);
		}
		const driverKey = normalizeDriverSessionIdKey(input.driverSessionId);
		if (driverKey) {
			const occupied = this.driverSessionIdIndex.get(driverKey);
			if (occupied) {
				throw new Error(`driverSessionId 已被其他活跃会话占用（roomId=${occupied}）：${input.driverSessionId}`);
			}
		}
		const meta: ConversationRoomMeta = {
			roomId,
			engine: input.engine,
			origin: input.origin,
			parentId: input.parentId,
			creatorClientId: input.creatorClientId,
			defaultAttachMode: input.defaultAttachMode ?? defaultAttachModeForOrigin(input.origin),
			cwd: input.cwd,
			sessionFile: input.sessionFile,
			driverSessionId: input.driverSessionId,
			draftOnlyForClientId: input.draftOnlyForClientId,
			createdAt: now,
			updatedAt: now,
		};
		const room: ConversationRoomRecord<TPayload> = {
			meta,
			payload: input.payload,
			subscribers: new Map(),
			leases: new Set(),
			lastActiveAt: now,
		};
		this.rooms.set(roomId, room);
		this.bindSessionFileIndex(roomId, meta.sessionFile);
		this.bindDriverSessionIdIndex(roomId, meta.driverSessionId);
		// 新建 Room 也要受空闲上限约束（仅驱逐更早的空闲无租约 Room）
		this.pruneIdleRooms(roomId);
		return room;
	}

	/**
	 * 按 `sessionFile` 幂等获取或创建 Room：同一归一化 `sessionFile` 始终返回同一个活跃 Room，
	 * 彻底防止同一磁盘转录文件被两个 Room 双写。
	 */
	ensureRoomBySessionFile(
		sessionFile: string,
		factory: () => CreateConversationRoomInput<TPayload>,
	): ConversationRoomRecord<TPayload> {
		const key = normalizeSessionFileKey(sessionFile);
		if (!key) throw new Error("ensureRoomBySessionFile: sessionFile 不能为空");
		const existingId = this.sessionFileIndex.get(key);
		if (existingId) {
			const existing = this.rooms.get(existingId);
			if (existing) {
				this.touch(existing);
				return existing;
			}
			// 索引指向已不存在的 Room（防御性清理）
			this.sessionFileIndex.delete(key);
		}
		const input = factory();
		const targetFile = input.sessionFile ?? sessionFile;
		if (normalizeSessionFileKey(targetFile) !== key) {
			throw new Error(`ensureRoomBySessionFile: factory 返回的 sessionFile 与入参不一致：${targetFile}`);
		}
		const room = this.createRoom({ ...input, sessionFile: targetFile });
		return room;
	}

	/** 按 `roomId` 获取 Room。 */
	getRoom(roomId: string): ConversationRoomRecord<TPayload> | undefined {
		return this.rooms.get(roomId);
	}

	/** 按 `sessionFile`（归一化）反查 Room。 */
	findBySessionFile(sessionFile: string | undefined | null): ConversationRoomRecord<TPayload> | undefined {
		const key = normalizeSessionFileKey(sessionFile);
		if (!key) return undefined;
		const roomId = this.sessionFileIndex.get(key);
		return roomId ? this.rooms.get(roomId) : undefined;
	}

	/** 按底层 `driverSessionId` 反查 Room。 */
	findByDriverSessionId(driverSessionId: string | undefined | null): ConversationRoomRecord<TPayload> | undefined {
		const key = normalizeDriverSessionIdKey(driverSessionId);
		if (!key) return undefined;
		const roomId = this.driverSessionIdIndex.get(key);
		return roomId ? this.rooms.get(roomId) : undefined;
	}

	/** 列出全部活跃 Room（含草稿）。 */
	listRooms(): ConversationRoomRecord<TPayload>[] {
		return [...this.rooms.values()];
	}

	/** 列出对指定客户端可见的 Room（过滤掉仅发起端可见的空白草稿）。 */
	listVisibleRooms(clientId: string): ConversationRoomRecord<TPayload>[] {
		return this.listRooms().filter((room) => {
			const draftOwner = room.meta.draftOnlyForClientId;
			return !draftOwner || draftOwner === clientId;
		});
	}

	/**
	 * 更新 Room 元数据并同步维护 `sessionFile` / `driverSessionId` 二级索引：
	 * - `roomId` / `createdAt` 永久不可变（尝试改动直接抛错）；
	 * - 目标 `sessionFile` / `driverSessionId` 若已被其他活跃 Room 占用，抛明确错误而非静默覆盖。
	 */
	updateRoomMeta(
		roomId: string,
		patch: Partial<Omit<ConversationRoomMeta, "roomId" | "createdAt" | "updatedAt">> & { roomId?: string },
	): ConversationRoomRecord<TPayload> {
		const room = this.rooms.get(roomId);
		if (!room) throw new Error(`Room 不存在：${roomId}`);
		if (patch.roomId !== undefined && patch.roomId !== roomId) {
			throw new Error(`roomId 永久不可变，禁止修改：${roomId} -> ${patch.roomId}`);
		}
		const hasSessionFile = Object.prototype.hasOwnProperty.call(patch, "sessionFile");
		const hasDriverSessionId = Object.prototype.hasOwnProperty.call(patch, "driverSessionId");
		const nextFileKey = hasSessionFile ? normalizeSessionFileKey(patch.sessionFile) : "";
		const nextDriverKey = hasDriverSessionId ? normalizeDriverSessionIdKey(patch.driverSessionId) : "";
		// 先做冲突校验（原子性：任何一项冲突都不修改现有状态）
		if (nextFileKey) {
			const occupied = this.sessionFileIndex.get(nextFileKey);
			if (occupied && occupied !== roomId) {
				throw new Error(`sessionFile 已被其他活跃会话占用（roomId=${occupied}）：${patch.sessionFile}`);
			}
		}
		if (nextDriverKey) {
			const occupied = this.driverSessionIdIndex.get(nextDriverKey);
			if (occupied && occupied !== roomId) {
				throw new Error(`driverSessionId 已被其他活跃会话占用（roomId=${occupied}）：${patch.driverSessionId}`);
			}
		}
		// 解除旧索引
		const prevFileKey = normalizeSessionFileKey(room.meta.sessionFile);
		if (hasSessionFile && prevFileKey && this.sessionFileIndex.get(prevFileKey) === roomId) {
			this.sessionFileIndex.delete(prevFileKey);
		}
		const prevDriverKey = normalizeDriverSessionIdKey(room.meta.driverSessionId);
		if (hasDriverSessionId && prevDriverKey && this.driverSessionIdIndex.get(prevDriverKey) === roomId) {
			this.driverSessionIdIndex.delete(prevDriverKey);
		}
		// 写入新值（undefined 字段不覆盖既有值，显式传 undefined 视为清除）
		const { roomId: _ignoredRoomId, ...rest } = patch;
		for (const [key, value] of Object.entries(rest)) {
			if (value !== undefined) {
				(room.meta as unknown as Record<string, unknown>)[key] = value;
			} else if (key === "sessionFile" || key === "driverSessionId" || key === "draftOnlyForClientId") {
				delete (room.meta as unknown as Record<string, unknown>)[key];
			}
		}
		room.meta.updatedAt = this.now();
		this.touch(room);
		this.bindSessionFileIndex(roomId, room.meta.sessionFile);
		this.bindDriverSessionIdIndex(roomId, room.meta.driverSessionId);
		return room;
	}

	/** 标记草稿已发布：清除 `draftOnlyForClientId`，使 Room 对所有客户端可见。 */
	markPublished(roomId: string): boolean {
		const room = this.rooms.get(roomId);
		if (!room) return false;
		if (room.meta.draftOnlyForClientId !== undefined) {
			delete room.meta.draftOnlyForClientId;
		}
		room.meta.updatedAt = this.now();
		this.touch(room);
		return true;
	}

	/**
	 * 将客户端附着到指定 Room：
	 * 若该客户端此前附着在其他 Room，先自动 `detach(clientId)`；随后取消目标 Room 的空闲回收定时器。
	 */
	attach(
		roomId: string,
		subscriber: AttachSubscriberInput,
	): { room: ConversationRoomRecord<TPayload>; subscriber: RoomSubscriber } {
		const room = this.rooms.get(roomId);
		if (!room) throw new Error(`Room 不存在：${roomId}`);
		const previousRoomId = this.clientAttachments.get(subscriber.clientId);
		if (previousRoomId && previousRoomId !== roomId) {
			this.detach(subscriber.clientId);
		}
		this.cancelIdleTimer(room);
		const record: RoomSubscriber = {
			clientId: subscriber.clientId,
			mode: subscriber.mode,
			viewSeq: subscriber.viewSeq,
			send: subscriber.send,
			attachedAt: subscriber.attachedAt ?? this.now(),
		};
		room.subscribers.set(record.clientId, record);
		this.clientAttachments.set(record.clientId, roomId);
		this.touch(room);
		return { room, subscriber: record };
	}

	/**
	 * 解除客户端附着：若原 Room 无订阅者且无活跃租约，则启动宽限期回收定时器，
	 * 并检查 `maxIdleRooms` 上限执行 LRU 驱逐（仅驱逐空闲无租约 Room）。
	 */
	detach(clientId: string): boolean {
		const roomId = this.clientAttachments.get(clientId);
		if (!roomId) return false;
		this.clientAttachments.delete(clientId);
		const room = this.rooms.get(roomId);
		if (!room) return true;
		room.subscribers.delete(clientId);
		this.touch(room);
		this.maybeScheduleIdleEviction(room);
		this.pruneIdleRooms();
		return true;
	}

	/** 切换某订阅者的附着权限（`"rw" | "ro"`）；Room 或订阅者不存在时返回 false。 */
	setMode(roomId: string, clientId: string, mode: RoomAttachMode): boolean {
		const room = this.rooms.get(roomId);
		if (!room) return false;
		const subscriber = room.subscribers.get(clientId);
		if (!subscriber) return false;
		subscriber.mode = mode;
		this.touch(room);
		return true;
	}

	/** 查询客户端当前附着（返回 `{ room, subscriber }`，未附着或索引失效时返回 undefined）。 */
	getClientAttachment(
		clientId: string,
	): { room: ConversationRoomRecord<TPayload>; subscriber: RoomSubscriber } | undefined {
		const roomId = this.clientAttachments.get(clientId);
		if (!roomId) return undefined;
		const room = this.rooms.get(roomId);
		const subscriber = room?.subscribers.get(clientId);
		if (!room || !subscriber) {
			this.clientAttachments.delete(clientId);
			return undefined;
		}
		return { room, subscriber };
	}

	/**
	 * 向 Room 所有订阅者广播消息：单订阅者 `send` 抛错会被捕获并继续发送其余端，不中断循环。
	 * 返回成功送达的端数。
	 */
	broadcast(roomId: string, msg: ServerMessage, excludeClientId?: string): number {
		const room = this.rooms.get(roomId);
		if (!room) return 0;
		let delivered = 0;
		for (const subscriber of room.subscribers.values()) {
			if (excludeClientId && subscriber.clientId === excludeClientId) continue;
			try {
				subscriber.send(msg);
				delivered++;
			} catch {
				// 单端发送失败（如连接已断开）不应影响其他订阅端
			}
		}
		this.touch(room);
		return delivered;
	}

	/** 仅向指定订阅者单播消息，返回是否送达（未订阅或发送抛错返回 false）。 */
	unicast(roomId: string, clientId: string, msg: ServerMessage): boolean {
		const room = this.rooms.get(roomId);
		const subscriber = room?.subscribers.get(clientId);
		if (!room || !subscriber) return false;
		try {
			subscriber.send(msg);
			this.touch(room);
			return true;
		} catch {
			return false;
		}
	}

	/** 获取活跃租约：持有期间 Room 永不回收；会取消已有的空闲回收定时器。 */
	acquireLease(roomId: string, leaseKey: string): boolean {
		const room = this.rooms.get(roomId);
		if (!room) return false;
		room.leases.add(leaseKey);
		this.cancelIdleTimer(room);
		this.touch(room);
		return true;
	}

	/** 释放租约：全部租约释放且无订阅者时重新进入空闲宽限期。 */
	releaseLease(roomId: string, leaseKey: string): boolean {
		const room = this.rooms.get(roomId);
		if (!room) return false;
		if (!room.leases.delete(leaseKey)) return false;
		this.touch(room);
		this.maybeScheduleIdleEviction(room);
		this.pruneIdleRooms();
		return true;
	}

	/** 若 Room 既无订阅者也无活跃租约，则启动宽限期回收定时器（定时器 `unref()` 不阻止进程退出）。 */
	private maybeScheduleIdleEviction(room: ConversationRoomRecord<TPayload>): void {
		if (room.subscribers.size > 0 || room.leases.size > 0) {
			this.cancelIdleTimer(room);
			return;
		}
		if (room.idleTimer) return;
		const roomId = room.meta.roomId;
		const timer = setTimeout(() => {
			room.idleTimer = undefined;
			// 定时器到期后再复核一次：期间若被重新附着或取得租约则放弃回收
			if (room.subscribers.size === 0 && room.leases.size === 0) {
				this.evictRoom(roomId);
			}
		}, this.gracePeriodMs);
		timer.unref?.();
		room.idleTimer = timer;
	}

	/** 超过 `maxIdleRooms` 时按 LRU（最久未使用优先）驱逐空闲且无租约的 Room；`keepRoomId` 不参与驱逐。 */
	private pruneIdleRooms(keepRoomId?: string): void {
		if (this.rooms.size <= this.maxIdleRooms) return;
		const candidates = [...this.rooms.values()]
			.filter((room) => room.meta.roomId !== keepRoomId && room.subscribers.size === 0 && room.leases.size === 0)
			// 稳定排序：lastActiveAt 相同时保持创建顺序，避免时钟冻结下误驱逐新 Room
			.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
		let excess = this.rooms.size - this.maxIdleRooms;
		for (const room of candidates) {
			if (excess <= 0) break;
			if (this.evictRoom(room.meta.roomId)) excess--;
		}
	}

	/** 立即驱逐指定 Room：清理定时器、订阅、二级索引与客户端附着，并触发 `onEvict`。 */
	evictRoom(roomId: string): boolean {
		const room = this.rooms.get(roomId);
		if (!room) return false;
		this.cancelIdleTimer(room);
		this.rooms.delete(roomId);
		this.unbindIndexes(room);
		for (const clientId of room.subscribers.keys()) {
			if (this.clientAttachments.get(clientId) === roomId) {
				this.clientAttachments.delete(clientId);
			}
		}
		room.subscribers.clear();
		this.onEvict?.(room);
		return true;
	}

	/** 销毁注册表：清理所有定时器与索引，并对每个 Room 调用 `onEvict`。 */
	dispose(): void {
		const rooms = [...this.rooms.values()];
		this.rooms.clear();
		this.sessionFileIndex.clear();
		this.driverSessionIdIndex.clear();
		this.clientAttachments.clear();
		for (const room of rooms) {
			this.cancelIdleTimer(room);
			room.subscribers.clear();
			room.leases.clear();
			this.onEvict?.(room);
		}
	}
}
