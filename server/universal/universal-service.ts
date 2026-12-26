import { existsSync } from "node:fs";
import type { EngineService, DispatchSession } from "../engine-service.js";
import type {
	ClientMessage,
	ConversationSummary,
	EngineId,
	QuestionAnswer,
	RoomAttachMode,
	ServerMessage,
	UiServiceInfo,
	AgentEngineCapabilities,
	BgServer,
} from "../protocol.js";
import { normalizePathKey, type ClientStateStore } from "../client-state.js";
import { isRoomWriteBlocked } from "../domains/command-routing.js";
import { RESTART_RESUME_PROMPT, runEngineInterruptedResume } from "../domains/restart-resume.js";
import type { PluginCommandDef } from "../plugins.js";
import { UniversalSessionStore } from "./session-store.js";
import { UniversalSession } from "./universal-session.js";
import { UniversalConversationStateStore } from "./universal-conv-state.js";
import { resolveRoomAttachMode } from "../conversation-registry.js";
import { UniversalRoomHub, type UniversalRoomSessionLike } from "./universal-room-hub.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalConversation } from "./universal-types.js";
import { MockAgentDriver } from "./drivers/mock-driver.js";
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import { getAppVersion } from "../pkg-info.js";
import { createLogger } from "../logger.js";

const serviceLog = createLogger("universal-service");

export type DriverFactory = (cwd: string) => BaseAgentDriver;

export class UniversalAgentService implements EngineService {
	private readonly cwd: string;
	private readonly dataDir: string;
	private readonly store: UniversalSessionStore;
	private readonly stateStore?: ClientStateStore;
	private readonly driverFactory: DriverFactory;
	readonly sessions = new Map<string, UniversalSession>();
	private readonly pending = new Map<string, Promise<UniversalSession>>();
	private readonly agentDir?: string;
	private readonly engine: string;
	/** 引擎级会话单源内存态仓库：所有 UniversalSession 共享同一份 */
	private readonly convStateStore: UniversalConversationStateStore;
	private roomHubStore?: UniversalRoomHub;
	/** 原始 sink → (clientId → 已包装 Room 帧装饰的 sink)，避免重复 attach 叠加包装 */
	private readonly sinkWrappers = new WeakMap<
		(msg: ServerMessage) => void,
		Map<string, (msg: ServerMessage) => void>
	>();

	/** 全局 Room 中枢（惰性创建，单引擎实例内唯一）。 */
	private get roomHub(): UniversalRoomHub {
		return (this.roomHubStore ??= new UniversalRoomHub(
			() => this.sessions as unknown as ReadonlyMap<string, UniversalRoomSessionLike>,
			this.engine as EngineId,
		));
	}

	/** 把发往指定客户端的 sink 包一层 Room 帧装饰（同一 raw send 只包装一次，不叠加）。 */
	private wrapSink(clientId: string, send: (msg: ServerMessage) => void): (msg: ServerMessage) => void {
		let byClient = this.sinkWrappers.get(send);
		if (!byClient) {
			byClient = new Map();
			this.sinkWrappers.set(send, byClient);
		}
		let wrapped = byClient.get(clientId);
		if (!wrapped) {
			wrapped = (msg: ServerMessage) => {
				let out = msg;
				try {
					out = this.decorateRoomFrame(clientId, msg);
				} catch (error) {
					serviceLog.warn("service.room.decorate_frame_failed", {
						clientId,
						msgType: msg.type,
						error: error instanceof Error ? error.message : String(error),
					});
				}
				send(out);
			};
			byClient.set(clientId, wrapped);
		}
		return wrapped;
	}

	private quiesced = false;
	private quiescedSince?: number;
	private socketCount = 0;

	pluginCommandsProvider?: () => PluginCommandDef[];
	onQuit?: () => boolean;
	onEngineConversations?: ((clientId: string, conversations: ConversationSummary[]) => void) | undefined;
	onEngineClientDisposed?: ((clientId: string) => void) | undefined;
	/** 获取同底层 CLI 兄弟引擎实例上的活跃后台任务（如 agy / agy-acp / agy-quick 互查） */
	siblingBgTasksProvider?: () => BgServer[];
	/** 本实例内后台任务变化时触发，用于通知同族兄弟引擎同步刷新面板 */
	onBgTasksChanged?: () => void;

	constructor(opts: {
		cwd: string;
		dataDir: string;
		agentDir?: string;
		stateStore?: ClientStateStore;
		driverFactory?: DriverFactory;
		engine?: string;
	}) {
		this.cwd = opts.cwd;
		this.dataDir = opts.dataDir;
		this.agentDir = opts.agentDir;
		this.engine = opts.engine ?? "claude";
		this.store = new UniversalSessionStore(opts.dataDir, this.engine);
		this.stateStore = opts.stateStore;
		this.driverFactory = opts.driverFactory ?? ((cwd: string) => new MockAgentDriver(cwd));
		// 计划自动清空由服务层统一广播，定时器不绑定任何单个 UniversalSession 的生命周期
		this.convStateStore = new UniversalConversationStateStore({
			onPlanAutoCleared: (convId, cwd) => this.broadcastPlanAutoCleared(convId, cwd),
		});
	}

	async attach(clientId: string, send: (msg: ServerMessage) => void): Promise<DispatchSession> {
		const wrappedSend = this.wrapSink(clientId, send);
		let session = this.sessions.get(clientId);
		if (!session) {
			const inflight = this.pending.get(clientId);
			if (inflight) {
				session = await inflight;
			} else {
				const creating = Promise.resolve().then(() => {
					let effectiveCwd = this.cwd;
					const saved = this.stateStore?.get(clientId);
					const engineSaved = this.stateStore?.getEngineSession?.(clientId, this.engine);
					const candidateCwd =
						engineSaved?.cwd || (this.engine !== "agy-quick" && this.engine !== "agy-q" ? saved?.lastCwd : undefined);
					// agy-quick 固定以自身默认工作目录（如 ~/lbrain/mode/quick）作为初始目录，不被其他引擎留下的全局 lastCwd 覆盖
					if (candidateCwd && candidateCwd !== this.cwd) {
						try {
							if (existsSync(candidateCwd)) {
								effectiveCwd = candidateCwd;
							}
						} catch (error) {
							serviceLog.debug("service.attach.cwd_exists_check_failed", {
								clientId,
								candidateCwd,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
					// 只有真的从历史恢复到别的目录才算「打开过这个项目」；启动默认目录不登记，
					// 否则从没打开过的目录会以 lastUsed:0 出现在左栏项目列表里。
					if (effectiveCwd !== this.cwd && typeof this.stateStore?.remember === "function") {
						this.stateStore.remember(clientId, effectiveCwd, { promote: false });
					}

					const driver = this.driverFactory(effectiveCwd);
					const created = new UniversalSession({
						clientId,
						cwd: effectiveCwd,
						dataDir: this.dataDir,
						agentDir: this.agentDir,
						send: wrappedSend,
						store: this.createScopedStore(clientId),
						stateStore: this.stateStore,
						driver,
						driverFactory: this.driverFactory,
						engine: this.engine,
						initialConvId: engineSaved?.sessionRef,
						convStateStore: this.convStateStore,
						pluginCommandsProvider: () => this.pluginCommandsProvider?.() ?? [],
						onQuit: () => this.onQuit?.() ?? false,
						findStreamingPeer: (cwd, convId) => this.findStreamingPeer(clientId, cwd, convId),
						resolvePeerToolApproval: (convId, id, decision, editedParams, reason) =>
							this.resolvePeerToolApproval(clientId, convId, id, decision, editedParams, reason),
						resolvePeerQuestion: (convId, id, answers, cancelled, cancelReason) =>
							this.resolvePeerQuestion(clientId, convId, id, answers, cancelled, cancelReason),
						ensurePeerRoomViewer: (convId, peerOwnerClientId) =>
							this.ensurePeerRoomViewer(clientId, convId, peerOwnerClientId),
						listPeerStreamingTurns: () => this.listPeerStreamingTurns(clientId),
						notifyPeerViewers: (cwd, convId, opts) => this.notifyPeerViewers(clientId, cwd, convId, opts),
						broadcastPeerDelta: (cwd, convId, msg) => this.broadcastPeerDelta(clientId, cwd, convId, msg),
						listPeerBgTasks: () => this.listPeerBgTasks(clientId),
						listSiblingEngineBgTasks: () => this.siblingBgTasksProvider?.() ?? [],
						onBgTasksChanged: () => {
							// 通知本引擎实例内其他客户端实时刷新后台任务列表（refreshBgTasks 只推本地，不反向触发此回调）
							this.refreshBgTasks(clientId);
							this.onBgTasksChanged?.();
						},
						onLocalConversations: (conversations) => this.onEngineConversations?.(clientId, conversations),
						onDisposed: () => {
							// 客户端会话彻底销毁：先同步可能转移的 Room 并驱逐仍归属它的 Room，再清掉 viewer 残留
							this.roomHubStore?.onOwnerDisposed(clientId);
							this.roomHubStore?.removeViewer(clientId);
							this.onEngineClientDisposed?.(clientId);
						},
						onConversationSwitched: (convId) => {
							this.roomHubStore?.onConversationSwitched(clientId, convId);
						},
					});
					this.sessions.set(clientId, created);
					return created;
				});
				this.pending.set(clientId, creating);
				try {
					session = await creating;
				} finally {
					this.pending.delete(clientId);
				}
			}
		}
		session.attachSink(wrappedSend);
		void this.triggerInterruptedResume(clientId, session).catch(() => {});
		return session;
	}

	protected async triggerInterruptedResume(clientId: string, session: UniversalSession): Promise<void> {
		if (!this.stateStore || session.isDisposed) return;
		await runEngineInterruptedResume({
			clientId,
			engineId: this.engine,
			stateStore: this.stateStore,
			isQuiesced: () => this.quiesced || session.isDisposed,
			emitNotice: (msg) => session.emitNotice(msg.level, msg.text, msg.textEn),
			restoreAndContinue: async (entry) => {
				if (
					entry.cwd &&
					normalizePathKey(entry.cwd) !== normalizePathKey(session.currentCwd) &&
					existsSync(entry.cwd)
				) {
					await session.setCwd(entry.cwd);
				}
				await session.switchSession("", entry.sessionId);
				if (session.isConversationLastTurnCompleted(entry.sessionId)) {
					console.log(
						`[resume:${this.engine}] 会话「${entry.title}」(${entry.sessionId ?? ""}) 最新轮次已在底层完成，跳过重启续跑`,
					);
					return;
				}
				void session.prompt(RESTART_RESUME_PROMPT).catch((err) => {
					const msg = err instanceof Error ? err.message : String(err);
					console.warn(`[resume:${this.engine}] 自动续跑发送失败「${entry.title}」:`, msg);
					session.emitNotice(
						"warning",
						`重启后自动续跑「${entry.title}」失败（${msg}），请手动发送消息继续。`,
						`Failed to automatically continue "${entry.title}" after restart (${msg}). Send a message to continue manually.`,
					);
				});
			},
		});
	}

	detach(clientId: string, send?: (msg: ServerMessage) => void): void {
		const session = this.sessions.get(clientId);
		if (session) {
			if (send) {
				session.detachSink(this.wrapSink(clientId, send));
				// 全部 sink 移除后同步退订，避免幽灵 subscriberCount
				if (session.sinkCount() === 0) this.roomHubStore?.detachViewer(clientId);
			} else {
				session.dispose();
				this.sessions.delete(clientId);
				this.roomHubStore?.detachViewer(clientId);
			}
		} else {
			this.roomHubStore?.detachViewer(clientId);
		}
	}

	get(clientId: string): DispatchSession | undefined {
		return this.sessions.get(clientId);
	}

	/** 记录客户端最近一次携带的 viewSeq（单调取大）。 */
	recordViewSeq(viewerClientId: string, viewSeq: number | undefined): void {
		this.roomHub.recordViewSeq(viewerClientId, viewSeq);
	}

	/** 为快照/增量帧注入 viewSeq / origin / readOnly / subscriberCount（含 state.conversations 补齐）。 */
	decorateRoomFrame(viewerClientId: string, msg: ServerMessage): ServerMessage {
		return this.roomHub.decorateFrame(viewerClientId, msg);
	}

	/** 查询本引擎当前是否存在匹配目标的活跃 Room / 会话（跨引擎 attach_conversation 路由探测用，无副作用）。 */
	hasRoom(target: {
		conversationId?: string;
		roomId?: string;
		sessionFile?: string;
		sessionId?: string;
		cwd?: string;
	}): boolean {
		const hub = this.roomHub;
		hub.syncFromSessions();
		return Boolean(hub.findRoom(target));
	}

	/** 解除客户端在当前引擎上的 Room 附着（切换引擎时由门面统一调用）。 */
	closeSharedConversation(viewerClientId: string): void {
		this.roomHubStore?.detachViewer(viewerClientId);
	}

	/**
	 * 全局会话模型统一附着入口：按 roomId / conversationId / sessionFile / sessionId / cwd 定位活跃 Room，
	 * 命中后登记订阅者并切到目标会话（必要时先切 cwd）；未命中则按会话标识降级打开历史会话。
	 */
	async attachConversation(
		viewerClientId: string,
		target: {
			conversationId?: string;
			roomId?: string;
			sessionFile?: string;
			sessionId?: string;
			owner?: string;
			cwd?: string;
			mode?: RoomAttachMode;
			viewSeq?: number;
		},
		send: (msg: ServerMessage) => void,
	): Promise<boolean> {
		if (!viewerClientId) return false;
		const hub = this.roomHub;
		// viewSeq 延后到真正 attachViewer 时写入，避免旧会话在途帧被提前打上新序号
		let conversationId = String(target.conversationId ?? target.roomId ?? "").trim();
		let sessionFile = String(target.sessionFile ?? "").trim();
		let sessionId = String(target.sessionId ?? "").trim();
		const targetCwd = String(target.cwd ?? "").trim();
		// 兼容旧 peer 临时标识：peer:<owner>:<convId> / peerfile:<path>
		if (conversationId.startsWith("peer:")) {
			const rest = conversationId.slice("peer:".length);
			const sep = rest.lastIndexOf(":");
			if (sep > 0) conversationId = rest.slice(sep + 1);
		} else if (!sessionFile && sessionId.startsWith("peerfile:")) {
			sessionFile = sessionId.slice("peerfile:".length);
			sessionId = "";
		}
		const fail = (text: string, textEn: string): false => {
			serviceLog.warn("service.room.attach_failed", {
				viewerClientId,
				conversationId,
				reason: text,
			});
			try {
				send({ type: "notice", level: "error", text, textEn });
			} catch (error) {
				serviceLog.debug("service.room.fail_notice_send_failed", {
					viewerClientId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return false;
		};
		// 确保 viewer 的会话存在（未 attach 时按需建立）
		let viewerSession = this.sessions.get(viewerClientId);
		if (!viewerSession || viewerSession.isDisposed) {
			viewerSession = (await this.attach(viewerClientId, send)) as UniversalSession;
		}
		hub.syncFromSessions();
		let room = hub.findRoom({ conversationId, sessionFile, sessionId, cwd: targetCwd });
		if (!room) {
			// 全进程无活跃 Room：按会话标识降级打开历史会话，打开后重新登记
			const openId = sessionId || sessionFile || conversationId;
			if (!openId) return fail("目标会话不存在或已结束", "The target conversation no longer exists or has ended.");
			if (
				targetCwd &&
				normalizePathKey(targetCwd) !== normalizePathKey(viewerSession.currentCwd) &&
				existsSync(targetCwd)
			) {
				try {
					await viewerSession.setCwd(targetCwd, { deferSnapshot: true });
				} catch (err) {
					return fail(
						`切换工作目录失败：${(err as Error).message}`,
						`Failed to switch workspace: ${(err as Error).message}`,
					);
				}
			}
			try {
				if (sessionFile || sessionId) {
					await viewerSession.switchSession(sessionFile || openId, sessionId || (sessionFile ? undefined : openId));
				} else {
					await viewerSession.switchConversation(openId);
				}
			} catch (err) {
				return fail(`打开会话失败：${(err as Error).message}`, `Failed to open session: ${(err as Error).message}`);
			}
			hub.syncFromSessions();
			const openedId = viewerSession.activeConversationId();
			room = hub.findRoom({ conversationId: openedId || conversationId, sessionFile, sessionId, cwd: targetCwd });
			if (!room) return fail("目标会话不存在或已结束", "The target conversation no longer exists or has ended.");
		}
		const ownerId = room.payload?.ownerClientId ?? "";
		const ownerSession = ownerId ? this.sessions.get(ownerId) : undefined;
		const convId = room.payload?.convId ?? room.meta.roomId;
		const ownerConv = ownerSession && !ownerSession.isDisposed ? ownerSession.findRoomConversation(convId) : undefined;
		// 对端正在运行该会话时默认只读观战；空闲会话沿用 Room 默认模式
		const peerLive = Boolean(
			ownerId &&
			ownerId !== viewerClientId &&
			ownerSession &&
			!ownerSession.isDisposed &&
			ownerSession.isConvStreamingLocal(convId),
		);
		// 未显式指定模式时交由统一裁定：manual 保留用户选择，auto-live 在对端空闲后回落默认权限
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
		const roomCwd = room.meta.cwd || ownerConv?.cwd || targetCwd;
		// 目标在不同目录且目录存在：先切 cwd 再切会话，避免文件树/SCM 停留在旧项目
		if (roomCwd && normalizePathKey(roomCwd) !== normalizePathKey(viewerSession.currentCwd) && existsSync(roomCwd)) {
			try {
				await viewerSession.setCwd(roomCwd, { deferSnapshot: true });
			} catch (err) {
				return fail(
					`切换工作目录失败：${(err as Error).message}`,
					`Failed to switch workspace: ${(err as Error).message}`,
				);
			}
		}
		// 若另一客户端正在运行/持有该会话（含未落盘子代理），先装入本端内存，保持现有 peer 镜像链路
		if (ownerId && ownerId !== viewerClientId && ownerConv && !viewerSession.findRoomConversation(convId)) {
			viewerSession.adoptRoomConversation(ownerConv);
		}
		// 先登记订阅者，后续切会话推送的首帧快照即可带上 viewSeq / origin / readOnly / subscriberCount
		const decoratedSend = (msg: ServerMessage) => {
			let out = msg;
			try {
				out = hub.decorateFrame(viewerClientId, msg);
			} catch (error) {
				serviceLog.warn("service.room.decorate_viewer_frame_failed", {
					viewerClientId,
					msgType: msg.type,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			send(out);
		};
		const attached = hub.attachViewer(
			room.meta.roomId,
			viewerClientId,
			mode,
			decoratedSend,
			target.viewSeq,
			modeSource,
		);
		if (!attached) return fail("附着会话失败", "Failed to attach the conversation.");
		const activeId = viewerSession.activeConversationId();
		if (activeId !== convId) {
			try {
				if (viewerSession.findRoomConversation(convId)) {
					await viewerSession.switchConversation(convId);
				} else {
					const file = room.meta.sessionFile ?? sessionFile ?? convId;
					await viewerSession.switchSession(file, sessionId || convId);
				}
			} catch (err) {
				hub.detachViewer(viewerClientId);
				return fail(
					`切换对话失败：${(err as Error).message}`,
					`Failed to switch conversation: ${(err as Error).message}`,
				);
			}
		}
		// 保证至少推送一帧带 Room 元数据的快照（已在目标会话时 switch 不会触发）
		try {
			viewerSession.flushSnapshot(true);
		} catch (error) {
			serviceLog.warn("service.room.flush_snapshot_failed", {
				viewerClientId,
				conversationId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return true;
	}

	/**
	 * 切换客户端在指定 Room 上的附着权限（rw ↔ ro）：同步订阅记录并立即推送最新快照。
	 */
	setRoomMode(viewerClientId: string, roomId: string, mode: RoomAttachMode): boolean {
		if (!viewerClientId || (mode !== "rw" && mode !== "ro")) return false;
		const hub = this.roomHub;
		hub.syncFromSessions();
		const targetRoom = hub.registry.getRoom(roomId) ?? hub.findRoom({ conversationId: roomId, roomId });
		// 未命中该 Room：直接返回 false，避免跨引擎路由被「恒 true」短路
		if (!targetRoom) return false;
		const session = this.sessions.get(viewerClientId);
		const prevView = hub.viewerOf(viewerClientId);
		const from: RoomAttachMode | "" = prevView?.roomId === targetRoom.meta.roomId ? (prevView.mode ?? "") : "";
		if (!hub.setMode(targetRoom.meta.roomId, viewerClientId, mode, "manual")) {
			// 调用方正查看该会话且非本地流式房主，但因时序或 Room 重建漏登记订阅者时，按目标模式自愈补挂
			const active = session && !session.isDisposed ? session.activeConversationId() : "";
			const viewingTarget = Boolean(
				session &&
				!session.isDisposed &&
				active &&
				(active === targetRoom.meta.roomId || active === roomId) &&
				!session.isConvStreamingLocal(active),
			);
			if (!viewingTarget || !session) return false;
			const attached = hub.attachViewer(
				targetRoom.meta.roomId,
				viewerClientId,
				mode,
				(msg) => session.emitToClient(msg),
				hub.viewSeqOf(viewerClientId),
				"manual",
			);
			if (!attached) return false;
			serviceLog.info("room_mode_switched", {
				viewerClientId,
				convId: targetRoom.payload?.convId ?? targetRoom.meta.roomId,
				from,
				to: mode,
				source: "manual",
			});
		}
		if (session && !session.isDisposed) {
			const active = session.activeConversationId();
			if (!active || active === targetRoom.meta.roomId || active === roomId) {
				try {
					session.flushSnapshot(true);
				} catch (error) {
					serviceLog.debug("service.room.mode_flush_snapshot_failed", {
						viewerClientId,
						roomId: targetRoom.meta.roomId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		return true;
	}

	/**
	 * 只读门禁：客户端当前在 Universal Room 处于 ro 时，拦截 CLIENT_ROOM_ACCESS 标记为 write 的操作并回执明确 notice；
	 * read / attach / global 类消息返回 false 交回正常分发。
	 */
	dispatchSharedConversationMessage(viewerClientId: string, message: ClientMessage): boolean {
		const hub = this.roomHub;
		const view = hub.viewerOf(viewerClientId);
		if (!view || view.mode !== "ro") return false;
		if (!isRoomWriteBlocked(message, "ro")) return false;
		// 终端挂载与尺寸同步由前端组件自动触发，只读观战下静默忽略，避免弹出无意义的错误红条
		if (message.type === "terminal_attach" || message.type === "terminal_resize") return true;
		const text = `当前会话为只读模式，无法执行「${message.type}」；请先解锁读写权限后再操作。`;
		const textEn = `This conversation is read-only; "${message.type}" is blocked. Unlock read-write mode first.`;
		let delivered = false;
		try {
			delivered = view.roomId
				? hub.unicast(view.roomId, viewerClientId, { type: "notice", level: "error", text, textEn })
				: false;
		} catch {}
		if (!delivered) {
			const session = this.sessions.get(viewerClientId);
			try {
				session?.emitNotice("error", text, textEn);
			} catch {}
		}
		return true;
	}

	/**
	 * 为单个 clientId 包装存储代理：写入落盘后向同目录的其他客户端广播变更，
	 * 读操作（尤其是 listConversations 内部的 CLI 同步）直接委托原始 store，避免循环广播。
	 */
	private createScopedStore(clientId: string): UniversalSessionStore {
		const baseStore = this.store;
		const service = this;
		const scoped = Object.create(baseStore) as UniversalSessionStore;
		scoped.listConversations = (cwd: string) => baseStore.listConversations(cwd);
		scoped.listConversationSummaries = (cwd: string) => baseStore.listConversationSummaries(cwd);
		scoped.listConversationSummariesAsync = (cwd: string) => baseStore.listConversationSummariesAsync(cwd);
		scoped.listConversationsAsync = (cwd: string) => baseStore.listConversationsAsync(cwd);
		scoped.loadConversation = (cwd: string, convId: string, opts?: { allowSiblingEngines?: boolean }) =>
			baseStore.loadConversation(cwd, convId, opts);
		scoped.loadConversationAsync = (cwd: string, convId: string, opts?: { allowSiblingEngines?: boolean }) =>
			baseStore.loadConversationAsync(cwd, convId, opts);
		scoped.getGlobalDriverSessionIds = () => baseStore.getGlobalDriverSessionIds();
		scoped.getGlobalDriverSessionIdsAsync = () => baseStore.getGlobalDriverSessionIdsAsync();
		scoped.saveConversation = async (cwd, conv) => {
			await baseStore.saveConversation(cwd, conv);
			if (conv?.id) {
				service.notifyConversationChange(clientId, cwd, conv.id, "updated");
			}
		};
		scoped.renameConversation = async (cwd: string, convId: string, title: string) => {
			await baseStore.renameConversation(cwd, convId, title);
			if (convId) {
				service.notifyConversationChange(clientId, cwd, convId, "updated");
			}
		};
		scoped.deleteConversation = async (cwd: string, convId: string) => {
			await baseStore.deleteConversation(cwd, convId);
			if (convId) {
				service.notifyConversationChange(clientId, cwd, convId, "deleted");
			}
		};
		return scoped;
	}

	/**
	 * 将某客户端的对话变更（新增/更新/重命名/删除）通知同工作目录下的其他客户端
	 */
	private notifyConversationChange(
		sourceClientId: string,
		cwd: string,
		convId: string,
		kind: "updated" | "deleted",
	): void {
		if (!cwd || !convId) return;
		const targetCwdKey = normalizePathKey(cwd);
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			if (normalizePathKey(session.currentCwd) !== targetCwdKey) continue;
			try {
				session.syncExternalConversation(cwd, convId, kind);
			} catch (error) {
				serviceLog.warn("service.notify_conversation_change_failed", {
					sourceClientId,
					targetClientId: otherClientId,
					cwd,
					convId,
					kind,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/**
	 * 确保正在通过 peer 镜像观看对端流式会话的客户端已登记为该 Room 的订阅者（默认只读）。
	 * 已附着同一 Room 且确实在订阅者表中时保留用户当前选择的模式，不把解锁后的 rw 重置回 ro。
	 */
	private ensurePeerRoomViewer(viewerClientId: string, convId: string, peerOwnerClientId?: string): void {
		if (!viewerClientId || !convId) return;
		const session = this.sessions.get(viewerClientId);
		if (!session || session.isDisposed) return;
		const hub = this.roomHub;
		hub.syncFromSessions();
		let room = hub.registry.getRoom(convId) ?? hub.findRoom({ conversationId: convId });
		// 若已明确识别到正在流式运行的对端，但 Room 未登记或归属仍指向查看端自身，先纠正归属再挂接
		if (peerOwnerClientId && peerOwnerClientId !== viewerClientId) {
			const streamingOwner = this.sessions.get(peerOwnerClientId);
			if (streamingOwner && !streamingOwner.isDisposed) {
				const ownerConv = streamingOwner.findRoomConversation(convId);
				if (ownerConv && (!room || room.payload?.ownerClientId === viewerClientId)) {
					room = hub.registerConversation(peerOwnerClientId, ownerConv, streamingOwner.currentCwd) ?? room;
					if (room && room.payload?.ownerClientId === viewerClientId) {
						room.payload = { ownerClientId: peerOwnerClientId, convId: ownerConv.id };
					}
				}
			}
		}
		if (!room) return;
		const ownerId = room.payload?.ownerClientId ?? "";
		if (!ownerId || ownerId === viewerClientId) return;
		const prevView = hub.viewerOf(viewerClientId);
		const isSubscribed = room.subscribers.has(viewerClientId);
		if (
			isSubscribed &&
			prevView?.roomId === room.meta.roomId &&
			(prevView.mode === "ro" || prevView.modeSource === "manual")
		) {
			return;
		}
		const keepManual = prevView?.roomId === room.meta.roomId && prevView.modeSource === "manual" && prevView.mode;
		const mode: RoomAttachMode = keepManual ? keepManual : "ro";
		const modeSource = keepManual ? "manual" : "auto-live";
		hub.attachViewer(
			room.meta.roomId,
			viewerClientId,
			mode,
			(msg) => session.emitToClient(msg),
			hub.viewSeqOf(viewerClientId),
			modeSource,
		);
	}

	/** 计划全部 done 后由共享仓库延迟清空：广播 plan_updated(null) 给所有正在查看该会话的在线 session */
	private broadcastPlanAutoCleared(convId: string, _cwd?: string): void {
		if (!convId) return;
		const msg: ServerMessage = { type: "plan_updated", conversationId: convId, plan: null };
		for (const [targetClientId, session] of this.sessions.entries()) {
			if (!session || session.isDisposed) continue;
			if (session.activeConversationId() !== convId) continue;
			try {
				session.forwardPeerDelta(msg);
			} catch (error) {
				serviceLog.warn("service.broadcast_peer_delta_failed", {
					targetClientId,
					cwd: session.currentCwd,
					convId,
					msgType: msg.type,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** 判断发起端在目标会话的 Room 中是否处于只读观战模式（ro 下禁止跨端批准工具或作答问卷） */
	private isViewerReadOnlyForConv(sourceClientId: string, convId: string): boolean {
		const view = this.roomHubStore?.viewerOf(sourceClientId);
		if (view && (!view.roomId || !convId || view.roomId === convId)) {
			return view.mode === "ro";
		}
		// 竞态兜底：若目标会话正由其他端流式运行且本端尚未通过 Room 解锁 rw（如首帧防抖尚未完成），默认按只读拦截
		if (convId) {
			for (const [otherClientId, session] of this.sessions.entries()) {
				if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
				if (session.isConvStreamingLocal(convId)) return true;
			}
		}
		return false;
	}

	/** 跨端审批转发：校验非只读且仅命中归属目标 convId 的挂起审批，防止多会话同前缀 ID 错会话执行 */
	private resolvePeerToolApproval(
		sourceClientId: string,
		convId: string,
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	): boolean {
		if (!convId || this.isViewerReadOnlyForConv(sourceClientId, convId)) return false;
		// 优先按 Room 登记的宿主定向转发，再按 convId 精确匹配其余会话，绝不按裸 id 盲扫
		const ownerId = this.roomHubStore?.registry.getRoom(convId)?.payload?.ownerClientId;
		if (ownerId && ownerId !== sourceClientId) {
			const ownerSession = this.sessions.get(ownerId);
			if (ownerSession && !ownerSession.isDisposed) {
				if (ownerSession.resolveToolApprovalLocal(id, decision, editedParams, reason, convId)) return true;
			}
		}
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || otherClientId === ownerId || !session || session.isDisposed) continue;
			if (session.resolveToolApprovalLocal(id, decision, editedParams, reason, convId)) return true;
		}
		return false;
	}

	/** 跨端问卷转发：校验非只读且仅命中归属目标 convId 的挂起问卷，防止多会话同前缀 ID 错会话执行 */
	private resolvePeerQuestion(
		sourceClientId: string,
		convId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean {
		if (!convId || this.isViewerReadOnlyForConv(sourceClientId, convId)) return false;
		const ownerId = this.roomHubStore?.registry.getRoom(convId)?.payload?.ownerClientId;
		if (ownerId && ownerId !== sourceClientId) {
			const ownerSession = this.sessions.get(ownerId);
			if (ownerSession && !ownerSession.isDisposed) {
				if (ownerSession.resolveQuestionLocal(id, answers, cancelled, cancelReason, convId)) return true;
			}
		}
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || otherClientId === ownerId || !session || session.isDisposed) continue;
			if (session.resolveQuestionLocal(id, answers, cancelled, cancelReason, convId)) return true;
		}
		return false;
	}

	/** 查找正在对指定 convId 进行本地流式生成的其他客户端宿主会话（含宿主已切去其他目录但挂在 bgTurns 里的轮次） */
	private findStreamingPeer(sourceClientId: string, cwd: string, convId: string): UniversalSession | undefined {
		if (!cwd || !convId) return undefined;
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			if (session.isConvStreamingLocal(convId)) {
				return session;
			}
		}
		return undefined;
	}

	/** 汇总同引擎其他客户端正在运行中的会话（供左栏跨项目显示运行中状态） */
	private listPeerStreamingTurns(sourceClientId: string): Array<{ cwd: string; conv: UniversalConversation }> {
		const out: Array<{ cwd: string; conv: UniversalConversation }> = [];
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			out.push(...session.listLocalStreamingTurns());
		}
		return out;
	}

	/** 当宿主会话产生流式状态变更或轮次结束时，同步刷新同目录会话快照及跨目录客户端的运行中徽章 */
	private notifyPeerViewers(
		sourceClientId: string,
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	): void {
		if (!cwd || !convId) return;
		const targetCwdKey = normalizePathKey(cwd);
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			const sameCwd = normalizePathKey(session.currentCwd) === targetCwdKey;
			if (!sameCwd && !opts?.refreshSessions) continue;
			try {
				session.acceptPeerConversationUpdate(cwd, convId, sameCwd ? opts : { refreshSessions: true });
			} catch (error) {
				serviceLog.warn("service.notify_peer_viewers_failed", {
					sourceClientId,
					targetClientId: otherClientId,
					cwd,
					convId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** 将宿主会话产生的流式增量（message_delta / tool_delta）实时镜像转发给正在查看同一会话的其他客户端 */
	private broadcastPeerDelta(sourceClientId: string, cwd: string, convId: string, msg: ServerMessage): void {
		if (!cwd || !convId) return;
		const targetCwdKey = normalizePathKey(cwd);
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			if (normalizePathKey(session.currentCwd) !== targetCwdKey) continue;
			if (session.activeConversationId() !== convId) continue;
			try {
				session.forwardPeerDelta(msg);
			} catch {}
		}
	}

	async disposeAll(): Promise<void> {
		this.recordInterruptedRuns();
		for (const session of this.sessions.values()) {
			session.dispose();
		}
		this.sessions.clear();
		this.roomHubStore?.dispose();
		this.roomHubStore = undefined;
		// 服务销毁时统一清理共享会话单源状态与自动清空定时器
		this.convStateStore.dispose();
		// 等待 dispose -> finalizeTurn 排队的异步会话写入全部原子落盘，防止优雅重启/停机掐断进行中轮次的工作记录
		try {
			await this.store.flush();
		} catch (err) {
			console.warn("[universal] disposeAll flush 失败:", err);
			serviceLog.error("service.dispose_all.flush_failed", {
				engine: this.engine,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	recordInterruptedRuns(): void {
		if (!this.stateStore) return;
		const now = Date.now();
		for (const [clientId, session] of this.sessions.entries()) {
			if (!session || session.isDisposed) continue;
			try {
				const running = session.listLocalStreamingTurns();
				if (running.length === 0) continue;
				this.stateStore.saveInterrupted(
					clientId,
					running.map(({ cwd, conv }) => ({
						title: conv.title || "Untitled",
						cwd,
						at: now,
						engineId: this.engine,
						sessionId: conv.id,
					})),
					this.engine,
				);
			} catch (error) {
				serviceLog.warn("service.record_interrupted_runs_failed", {
					clientId,
					engine: this.engine,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	async resumeInterruptedInBackground(clientId: string): Promise<void> {
		if (this.quiesced) return;
		const noop = () => {};
		const session = (await this.attach(clientId, noop)) as UniversalSession;
		this.detach(clientId, noop);
		await this.triggerInterruptedResume(clientId, session);
	}

	noteSocketOpen(): void {
		this.socketCount++;
	}

	noteSocketClose(): void {
		this.socketCount = Math.max(0, this.socketCount - 1);
	}

	isQuiesced(): boolean {
		return this.quiesced;
	}

	quiesce(): void {
		this.quiesced = true;
		this.quiescedSince = Date.now();
	}

	unquiesce(): void {
		this.quiesced = false;
		this.quiescedSince = undefined;
	}

	quiesceInfo(): { quiesced: boolean; quiescedSince?: number } {
		return { quiesced: this.quiesced, quiescedSince: this.quiescedSince };
	}

	serviceStatus(): {
		pid: number;
		version: string;
		cwd: string;
		quiesced: boolean;
		quiescedSince?: number;
		connectedClients: number;
		activeConversations: number;
		pendingMessages: number;
		service: UiServiceInfo | null;
	} {
		return {
			pid: process.pid,
			version: getAppVersion(),
			cwd: this.cwd,
			quiesced: this.quiesced,
			quiescedSince: this.quiescedSince,
			connectedClients: this.socketCount,
			activeConversations: this.activeConversations(),
			pendingMessages: this.pendingMessages(),
			service: null,
		};
	}

	activeConversations(): number {
		let count = 0;
		for (const s of this.sessions.values()) {
			count += s.activeConversations();
		}
		return count;
	}

	pendingMessages(): number {
		return 0;
	}

	applyPluginAgentTools(): void {}

	applyPluginCommandCatalog(): void {}

	applyPluginMarkers(): void {
		for (const session of this.sessions.values()) {
			session.pushSettings();
		}
	}

	refreshBackgroundServers(): void {}

	async setLocale(clientId: string, locale: string): Promise<void> {
		const session = this.sessions.get(clientId);
		if (session) {
			await session.setLocale(locale);
		}
	}

	getCapabilities(): AgentEngineCapabilities {
		const first = this.sessions.values().next().value;
		return first ? first.getCapabilities() : DEFAULT_UNIVERSAL_CAPABILITIES;
	}

	/** 聚合其他客户端/Tab 的活跃 agy 后台任务，支持跨会话统一展示与跳转 */
	private listPeerBgTasks(excludeClientId: string): BgServer[] {
		const out: BgServer[] = [];
		for (const [cid, session] of this.sessions.entries()) {
			if (cid === excludeClientId || session.isDisposed) continue;
			for (const item of session.collectLocalAgyBgTasks()) {
				out.push(item);
			}
		}
		return out;
	}

	/** 汇总本引擎服务实例内所有活跃会话的后台任务（供同族引擎实例聚合展示） */
	collectAllBgTasks(): BgServer[] {
		const combined = new Map<string, BgServer>();
		for (const session of this.sessions.values()) {
			if (session.isDisposed) continue;
			for (const item of session.collectLocalAgyBgTasks()) {
				const key = item.taskId || `${item.origin ?? ""}:${item.name ?? ""}:${item.since}`;
				if (!combined.has(key)) combined.set(key, item);
			}
		}
		return [...combined.values()];
	}

	/** 主动向本实例所有已连接客户端重推后台任务列表（可选排除已推送过的发起端） */
	refreshBgTasks(excludeClientId?: string): void {
		for (const [cid, session] of this.sessions.entries()) {
			if ((excludeClientId && cid === excludeClientId) || session.isDisposed) continue;
			session.refreshBgTasks();
		}
	}
}
