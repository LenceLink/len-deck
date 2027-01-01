/**
 * DSH 引擎 Room 编排与转发（从 dsh-agent-service 抽离，零反向依赖）。
 *
 * - 承接 DshAgentService 的全部 Room 编排（attach / setRoomMode / 共享转发 / 问答路由 / 帧装饰等）；
 * - 承接 DshClientSession 的 Room 宿主适配辅助（只读门禁、帧归属提取、会话定位）；
 * - 通过结构化最小接口与 DshClientSession 协作，避免反向 import 造成循环依赖。
 */
import type { ClientMessage, QuestionAnswer, RoomAttachMode, ServerMessage } from "../protocol.js";
import { isRoomWriteBlocked } from "../domains/command-routing.js";
import { resolveRoomAttachMode, type ConversationRoomRecord } from "../conversation-registry.js";
import {
	DshRoomHub,
	type DshRoomConversationLike,
	type DshRoomPayload,
	type DshRoomSessionLike,
	type DshRoomTarget,
} from "./dsh-room-hub.js";
import { forwardDshRoomMessage, type DshRoomForwardSession } from "./dsh-room-forward.js";
import { withSharedSnapshotMeta } from "./dsh-room-helpers.js";
import type { DshRoomSnapshotViewer } from "./dsh-room-snapshot.js";

/** DshRoomCoordinator 与 DshClientSession 协作所需的最小宿主面（结构化接口，便于测试注入假体）。 */
export interface DshRoomSessionHost extends DshRoomSessionLike, DshRoomForwardSession {
	listRoomConversations(): DshRoomConversationLike[];
	findRoomConversation(id: string): DshRoomConversationLike | undefined;
	isConvStreamingLocal(convId: string): boolean;
	buildRoomSnapshot(convId?: string, viewer?: DshRoomSnapshotViewer): ServerMessage | null;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	emit?(msg: ServerMessage): void;
	flushSnapshot(forceFull?: boolean): void;
	switchSession(path: string, sessionId?: string): Promise<void>;
}

/** 客户端自建终端的私有操作：永不被共享 Room 接管。 */
const CLIENT_TERMINAL_OPS = new Set<ClientMessage["type"]>([
	"terminal_create",
	"terminal_attach",
	"terminal_input",
	"terminal_cli_paste",
	"terminal_resize",
	"terminal_kill",
	"rename_terminal",
]);

/** 附着/切换类消息：交回客户端自身分发（同时解除旧共享附着）。 */
const SHARED_RELEASE_TYPES = new Set<ClientMessage["type"]>([
	"new_chat",
	"new_cli_chat",
	"switch_session",
	"switch_conversation",
	"open_scheduled_conversation",
	"open_shared_conversation",
	"attach_conversation",
	"take_over_conversation",
	"switch_engine",
	"set_cwd",
]);

/** 左栏行级会话操作：指向别的会话时不算共享操作。 */
const PANEL_CONVERSATION_OPS = new Set<ClientMessage["type"]>([
	"dismiss_conversation",
	"rename_conversation",
	"pin_conversation",
	"persist_conversation",
]);

/** 交互应答由 resolveSharedQuestion / resolveSharedToolApproval 单独接管。 */
const INTERACTIVE_OPS = new Set<ClientMessage["type"]>(["question_answer", "tool_approval_response"]);

/**
 * DSH 引擎 Room 编排中枢：持有全局 DshRoomHub 与 sink 包装缓存，承载全部 Room 方法。
 * 泛型 S 保留具体会话类型，使 sharedConversationTarget 的 owner 可直接满足 EngineService 契约。
 */
export class DshRoomCoordinator<S extends DshRoomSessionHost = DshRoomSessionHost> {
	private hubStore?: DshRoomHub;
	private disposed = false;
	/** 原始 sink → (clientId → 已包装 Room 帧装饰的 sink)，避免重复 attach 叠加包装 */
	private readonly sinkWrappers = new WeakMap<
		(msg: ServerMessage) => void,
		Map<string, (msg: ServerMessage) => void>
	>();
	private readonly clients: () => ReadonlyMap<string, S>;

	constructor(clients: () => ReadonlyMap<string, S>) {
		this.clients = clients;
	}

	/** 当前 Room 中枢实例（未创建或已销毁时返回 undefined）。 */
	get hub(): DshRoomHub | undefined {
		return this.hubStore;
	}

	/** 新会话接入时恢复活性（允许 disposeAll 后重新 attach）。 */
	markActive(): void {
		this.disposed = false;
	}

	/** 惰性获取 Room 中枢；disposeAll 之后短路返回 undefined，绝不重建。 */
	private ensureHub(): DshRoomHub | undefined {
		if (this.disposed) return undefined;
		if (!this.hubStore) {
			this.hubStore = new DshRoomHub(() => this.clients(), "dsh");
		}
		return this.hubStore;
	}

	/** 把发往指定客户端的 sink 包一层 Room 帧装饰（同一 raw send 只包装一次，不叠加）。 */
	wrapSink(clientId: string, send: (msg: ServerMessage) => void): (msg: ServerMessage) => void {
		let byClient = this.sinkWrappers.get(send);
		if (!byClient) {
			byClient = new Map();
			this.sinkWrappers.set(send, byClient);
		}
		let wrapped = byClient.get(clientId);
		if (!wrapped) {
			wrapped = (msg: ServerMessage) => {
				send(this.decorateRoomFrame(clientId, msg));
			};
			byClient.set(clientId, wrapped);
		}
		return wrapped;
	}

	/** 记录客户端最近一次携带的 viewSeq（单调取大）。 */
	recordViewSeq(viewerClientId: string, viewSeq: number | undefined): void {
		this.ensureHub()?.recordViewSeq(viewerClientId, viewSeq);
	}

	/** 为快照/增量帧注入 viewSeq / origin / readOnly / subscriberCount。 */
	decorateRoomFrame(viewerClientId: string, msg: ServerMessage): ServerMessage {
		const hub = this.hubStore;
		return hub ? hub.decorateFrame(viewerClientId, msg) : msg;
	}

	/** 查询本引擎当前是否存在匹配目标的活跃 Room。 */
	hasRoom(target: DshRoomTarget): boolean {
		const hub = this.ensureHub();
		if (!hub) return false;
		hub.syncFromSessions();
		return Boolean(hub.findRoom(target));
	}

	/** 列出本引擎当前活跃的 Room（按需先同步各会话宿主）。 */
	listRooms(): ConversationRoomRecord<DshRoomPayload>[] {
		const hub = this.ensureHub();
		if (!hub) return [];
		hub.syncFromSessions();
		return hub.listRooms();
	}

	/** 解除客户端 Room 附着（保留有界 viewSeq 记录）。 */
	detachViewer(viewerClientId: string): void {
		this.hubStore?.detachViewer(viewerClientId);
	}

	/** 客户端彻底销毁：清掉其 viewer 条目并驱逐其持有的 Room。 */
	onOwnerDisposed(clientId: string): void {
		const hub = this.hubStore;
		if (!hub) return;
		hub.onOwnerDisposed(clientId);
		hub.removeViewer(clientId);
	}

	/** 客户端切换会话：通知 Room 中枢退订旧 Room。 */
	onConversationSwitched(clientId: string, convId: string): void {
		this.hubStore?.onConversationSwitched(clientId, convId);
	}

	/** 房主会话产生会话级帧时，镜像广播给该 Room 的所有订阅端。 */
	mirrorRoomFrame(ownerClientId: string, convId: string, msg: ServerMessage): void {
		const hub = this.hubStore;
		if (!hub || !convId) return;
		const room = hub.registry.getRoom(convId) ?? hub.findRoom({ conversationId: convId });
		if (!room) return;
		if (room.payload?.ownerClientId && room.payload.ownerClientId !== ownerClientId) return;
		hub.broadcastFrame(room.meta.roomId, msg, ownerClientId);
	}

	/** 当前客户端在指定目标会话上是否处于只读观战（仅当目标会话就是其附着的 Room 时生效）。 */
	isViewerReadOnly(clientId: string, convId?: string): boolean {
		const hub = this.hubStore;
		const view = hub?.viewerOf(clientId);
		if (!hub || !view || view.mode !== "ro" || !view.roomId) return false;
		const room = hub.registry.getRoom(view.roomId);
		const roomConvId = room?.payload?.convId ?? room?.meta.roomId ?? view.roomId;
		if (!convId) return true;
		return convId === roomConvId || convId === view.roomId;
	}

	/** 解析 viewer 当前附着的他人 Room（失效时自动解除附着并返回 undefined）。 */
	sharedConversationTarget(
		viewerClientId: string,
	): { conversationId: string; owner: S; ownerClientId: string } | undefined {
		const hub = this.hubStore;
		if (!hub || !viewerClientId) return undefined;
		const view = hub.viewerOf(viewerClientId);
		if (!view?.roomId) return undefined;
		const room = hub.registry.getRoom(view.roomId);
		const ownerId = room?.payload?.ownerClientId ?? "";
		const convId = room?.payload?.convId ?? room?.meta.roomId ?? "";
		if (!room || !ownerId || !convId) {
			hub.detachViewer(viewerClientId);
			return undefined;
		}
		// 房主本人附着自己的会话不算共享视图，交回本地分发
		if (ownerId === viewerClientId) return undefined;
		const owner = this.clients().get(ownerId);
		if (!owner || owner.isDisposed || !owner.findRoomConversation(convId)) {
			hub.detachViewer(viewerClientId);
			return undefined;
		}
		return { conversationId: convId, owner, ownerClientId: ownerId };
	}

	/** 向 viewer 投递一条协议消息（优先走 Room 订阅通道，失败回落会话 emit）。 */
	private deliverToViewer(viewerId: string, roomId: string, msg: ServerMessage): void {
		const hub = this.hubStore;
		if (hub && roomId && hub.unicast(roomId, viewerId, msg)) return;
		const viewer = this.clients().get(viewerId);
		if (viewer?.emit) viewer.emit(msg);
	}

	/** 向 viewer 回执 notice（优先走 Room 订阅通道，保证只读观战端可见）。 */
	private notifyViewer(
		viewerId: string,
		level: "info" | "warning" | "error",
		text: string,
		textEn: string,
		roomId?: string,
	): void {
		const hub = this.hubStore;
		const rid = roomId ?? hub?.viewerOf(viewerId)?.roomId ?? "";
		const msg: ServerMessage = { type: "notice", level, text, textEn };
		if (hub && rid && hub.unicast(rid, viewerId, msg)) return;
		const viewer = this.clients().get(viewerId);
		try {
			viewer?.emitNotice(level, text, textEn);
		} catch (err) {
			console.warn(`[dsh-room] 回执 notice 失败 (${viewerId}): ${(err as Error).message}`);
		}
	}

	/** 向 viewer 推送 owner 会话的权威快照（带 sharedConversation / viewSeq / readOnly 元数据）。 */
	private pushOwnerSnapshot(
		viewerId: string,
		target: { conversationId: string; owner: S; ownerClientId: string },
		readOnly: boolean,
		roomId: string,
	): void {
		const snapshot = target.owner.buildRoomSnapshot(target.conversationId, { clientId: viewerId, readOnly });
		if (!snapshot) {
			this.notifyViewer(
				viewerId,
				"error",
				"目标会话不存在或已结束",
				"The target conversation no longer exists or has ended.",
				roomId,
			);
			return;
		}
		const ensured = withSharedSnapshotMeta(snapshot, target.ownerClientId, target.conversationId, readOnly);
		this.deliverToViewer(viewerId, roomId, ensured);
	}

	/** 附着目标 Room：登记订阅者、推导默认模式并立即推送首帧快照。 */
	async attachRoom(
		viewerClientId: string,
		target: DshRoomTarget,
		send: (msg: ServerMessage) => void,
	): Promise<boolean> {
		if (!viewerClientId) return false;
		const hub = this.ensureHub();
		if (!hub) return false;
		let conversationId = String(target.conversationId ?? target.roomId ?? "").trim();
		let sessionFile = String(target.sessionFile ?? "").trim();
		let sessionId = String(target.sessionId ?? "").trim();
		let peerOwner = String(target.owner ?? "").trim();
		const targetCwd = String(target.cwd ?? "").trim();
		// 兼容旧 peer 临时标识：peer:<owner>:<convId> / peerfile:<path>
		if (conversationId.startsWith("peer:")) {
			const rest = conversationId.slice("peer:".length);
			const sep = rest.lastIndexOf(":");
			if (sep > 0) {
				peerOwner = rest.slice(0, sep);
				conversationId = rest.slice(sep + 1);
			}
		} else if (!sessionFile && sessionId.startsWith("peerfile:")) {
			sessionFile = sessionId.slice("peerfile:".length);
			sessionId = "";
		}
		const fail = (text: string, textEn: string): false => {
			try {
				send({ type: "notice", level: "error", text, textEn });
			} catch (err) {
				console.warn(`[dsh] attachRoom 失败通知发送异常: ${(err as Error).message}`);
			}
			return false;
		};
		hub.syncFromSessions();
		let room = hub.findRoom({ conversationId, sessionFile, sessionId, cwd: targetCwd });
		if (conversationId && peerOwner) {
			const ownerCs = this.clients().get(peerOwner);
			const ownerConv = ownerCs?.findRoomConversation(conversationId);
			if (ownerConv && ownerCs) room = hub.registerConversation(peerOwner, ownerConv, ownerCs.currentCwd) ?? room;
		}
		if (!room && (sessionFile || sessionId)) {
			// 无活跃 Room：先清掉旧 Room 残留附着，再按会话标识降级打开历史会话
			hub.detachViewer(viewerClientId);
			const viewerCs = this.clients().get(viewerClientId);
			if (viewerCs && !viewerCs.isDisposed) {
				try {
					await viewerCs.switchSession(sessionFile, sessionId || undefined);
					return true;
				} catch (err) {
					return fail(`打开会话失败：${(err as Error).message}`, `Failed to open session: ${(err as Error).message}`);
				}
			}
		}
		if (!room) return fail("目标会话不存在或已结束", "The target conversation no longer exists or has ended.");
		const ownerId = room.payload?.ownerClientId ?? "";
		const ownerSession = ownerId ? this.clients().get(ownerId) : undefined;
		const convId = room.payload?.convId ?? room.meta.roomId;
		const ownerConv = ownerSession && !ownerSession.isDisposed ? ownerSession.findRoomConversation(convId) : undefined;
		if (!ownerSession || ownerSession.isDisposed || !ownerConv) {
			hub.registry.evictRoom(room.meta.roomId);
			return fail("目标会话不存在或已结束", "The target conversation no longer exists or has ended.");
		}
		const peerLive = Boolean(ownerId !== viewerClientId && ownerSession.isConvStreamingLocal(convId));
		const prevView = hub.viewerOf(viewerClientId);
		const { mode, modeSource } = resolveRoomAttachMode({
			targetMode: target.mode,
			prevRoomId: prevView?.roomId,
			prevMode: prevView?.mode,
			prevModeSource: prevView?.modeSource,
			roomId: room.meta.roomId,
			defaultAttachMode: room.meta.defaultAttachMode,
			peerLive,
			isOwner: ownerId === viewerClientId,
		});
		const decoratedSend = hub.wrapSend(viewerClientId, send);
		const attached = hub.attachViewer(
			room.meta.roomId,
			viewerClientId,
			mode,
			decoratedSend,
			target.viewSeq,
			modeSource,
		);
		if (!attached) return fail("附着会话失败", "Failed to attach the conversation.");
		const viewerCs = this.clients().get(viewerClientId);
		if (ownerId === viewerClientId && viewerCs && !viewerCs.isDisposed) {
			if (viewerCs.activeConversationId() !== convId) {
				try {
					await viewerCs.switchConversation(convId);
				} catch (err) {
					hub.detachViewer(viewerClientId);
					return fail(
						`切换对话失败：${(err as Error).message}`,
						`Failed to switch conversation: ${(err as Error).message}`,
					);
				}
			}
			viewerCs.flushSnapshot(true);
			return true;
		}
		// 附着他人会话：立即向观战端推送一帧房主会话快照（带 sharedConversation / viewSeq / readOnly）
		const snapshot = ownerSession.buildRoomSnapshot(convId, { clientId: viewerClientId, readOnly: mode === "ro" });
		if (snapshot) {
			decoratedSend(withSharedSnapshotMeta(snapshot, ownerId, convId, mode === "ro"));
		}
		return true;
	}

	/** 切换客户端在指定 Room 上的附着权限（rw ↔ ro），并立即推送最新快照。 */
	setRoomMode(viewerClientId: string, roomId: string, mode: RoomAttachMode): boolean {
		if (!viewerClientId || (mode !== "rw" && mode !== "ro")) return false;
		const hub = this.ensureHub();
		if (!hub) return false;
		hub.syncFromSessions();
		const targetRoom = hub.registry.getRoom(roomId) ?? hub.findRoom({ conversationId: roomId, roomId });
		// 未命中该 Room / 未订阅该 Room：直接返回 false，避免跨引擎路由被「恒 true」短路
		if (!targetRoom) return false;
		if (!hub.setMode(targetRoom.meta.roomId, viewerClientId, mode, "manual")) return false;
		const ownerId = targetRoom.payload?.ownerClientId ?? "";
		const ownerSession = ownerId ? this.clients().get(ownerId) : undefined;
		const convId = targetRoom.payload?.convId ?? targetRoom.meta.roomId;
		const snapshot =
			ownerSession && !ownerSession.isDisposed
				? ownerSession.buildRoomSnapshot(convId, { clientId: viewerClientId, readOnly: mode === "ro" })
				: null;
		if (snapshot && ownerId !== viewerClientId) {
			hub.unicast(
				targetRoom.meta.roomId,
				viewerClientId,
				withSharedSnapshotMeta(snapshot, ownerId, convId, mode === "ro"),
			);
		}
		const session = this.clients().get(viewerClientId);
		if (session && !session.isDisposed) {
			const active = session.activeConversationId();
			if (!active || active === targetRoom.meta.roomId) session.flushSnapshot(true);
		}
		return true;
	}

	/** 分发 viewer 发往共享 Room 的消息：ro 门禁/快照，rw 全部转发给 ownerSession。 */
	dispatchSharedConversationMessage(viewerClientId: string, message: ClientMessage): boolean {
		if (!viewerClientId) return false;
		const hub = this.hubStore;
		if (!hub) return false;
		if ("ownerKind" in message && message.ownerKind === "client" && CLIENT_TERMINAL_OPS.has(message.type)) return false;
		const target = this.sharedConversationTarget(viewerClientId);
		if (!target) return false;
		const view = hub.viewerOf(viewerClientId);
		const roomId = view?.roomId ?? "";
		const readOnly = view?.mode === "ro";
		if (SHARED_RELEASE_TYPES.has(message.type)) {
			hub.detachViewer(viewerClientId);
			return false;
		}
		if (PANEL_CONVERSATION_OPS.has(message.type)) {
			const targetId = "id" in message && typeof message.id === "string" ? message.id : "";
			if (targetId !== target.conversationId) {
				const viewerOwns = Boolean(this.clients().get(viewerClientId)?.findRoomConversation(targetId));
				if (!readOnly || viewerOwns) return false;
				this.rejectReadOnly(viewerClientId, message.type, roomId);
				return true;
			}
		}
		if (readOnly) {
			if (message.type === "get_state") {
				this.pushOwnerSnapshot(viewerClientId, target, true, roomId);
				return true;
			}
			if (isRoomWriteBlocked(message, "ro")) {
				if (message.type === "terminal_attach" || message.type === "terminal_resize") return true;
				this.rejectReadOnly(viewerClientId, message.type, roomId);
				return true;
			}
			return false;
		}
		if (message.type === "get_state") {
			this.pushOwnerSnapshot(viewerClientId, target, false, roomId);
			return true;
		}
		if (INTERACTIVE_OPS.has(message.type)) return false;
		return forwardDshRoomMessage(
			{
				notify: (id, level, text, textEn) => this.notifyViewer(id, level, text, textEn, roomId),
				deliver: (id, msg) => this.deliverToViewer(id, roomId, msg),
			},
			viewerClientId,
			target,
			message,
		);
	}

	/** 只读门禁回执：明确错误 notice 并阻止写入。 */
	private rejectReadOnly(viewerClientId: string, op: string, roomId: string): void {
		const text = `当前会话为只读模式，无法执行「${op}」；请先解锁读写权限后再操作。`;
		const textEn = `This conversation is read-only; "${op}" is blocked. Unlock read-write mode first.`;
		this.notifyViewer(viewerClientId, "error", text, textEn, roomId);
	}

	/** 解析共享观战端的问答应答：ro 拒绝，rw 校验 owner 待答问题归属后转发。 */
	resolveSharedQuestion(
		viewerId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean {
		const hub = this.hubStore;
		if (!hub || !viewerId) return false;
		const view = hub.viewerOf(viewerId);
		if (!view?.roomId) return false;
		const target = this.sharedConversationTarget(viewerId);
		if (!target) return false;
		const roomId = view.roomId;
		if (view.mode === "ro") {
			this.rejectReadOnly(viewerId, "answer_question", roomId);
			return true;
		}
		const pending = target.owner.pendingQuestion;
		if (!pending || pending.id !== id || pending.conversationId !== target.conversationId) return false;
		const interaction = target.owner.interaction;
		if (!interaction || typeof interaction.answerQuestion !== "function") return false;
		void interaction.answerQuestion(id, answers, cancelled, cancelReason).catch((err: unknown) => {
			const text = err instanceof Error ? err.message : String(err);
			this.notifyViewer(viewerId, "error", `回答失败：${text}`, `Answer failed: ${text}`, roomId);
		});
		return true;
	}

	/** DSH 无工具审批：共享附着端显式返回 false（交回契约默认行为）。 */
	resolveSharedToolApproval(_viewerId: string, ..._args: unknown[]): boolean {
		return false;
	}

	/** 销毁 Room 中枢：清理注册表并禁止后续调用重建 hub。 */
	dispose(): void {
		this.hubStore?.dispose();
		this.hubStore = undefined;
		this.disposed = true;
	}
}
