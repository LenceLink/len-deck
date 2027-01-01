import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import type { MobileNotificationCallback } from "./mobile-notification-events.js";
import type { EngineService } from "./engine-service.js";
import { VERSION, getAgentDir, ModelRuntime, type AgentSession } from "@earendil-works/pi-coding-agent";
import { ClientStateStore } from "./client-state.js";
import { recordPiInterruptedRuns } from "./domains/restart-resume.js";
import { ClaimStore } from "./claim-store.js";
import { isBotExecutionRegistered } from "./device-center/bot-execution.js";
import { toServiceInfo, launchOrigin } from "./launch-origin.js";
import { isPseudoClientId, isDeviceTaskClientId, isOrphanAdoptionExcludedClientId } from "./client-id-utils.js";
const isSharedExecutionClientId = (id: string) => isPseudoClientId(id) || isDeviceTaskClientId(id);
import { pickAdoptableOrphan, sameCwd, type OrphanCandidate } from "./orphan-manager.js";
import { findMostRecentSessionFileFast } from "./session-parser.js";
import { isRemoteWorkspaceUri, resolveWorkspaceSessionDir } from "./remote-ssh-service.js";
import { getMaxOpenConversations } from "./agent-formatters.js";
import { collectSubagentDescendantIds } from "./subagents.js";
import { conversationIdentity } from "./conversation-identity.js";
import { filterEnabledModels } from "./model-resolver.js";
import { wrapModelRuntimeWithProviderGuard } from "./model-provider-guard.js";
import { armDelay } from "./plugin-schedule.js";
import { createLogger } from "./logger.js";
import type { ToolGuardHook } from "./tool-guards.js";
import type {
	ServerMessage,
	ClientMessage,
	ConversationSummary,
	UiServiceInfo,
	QuestionAnswer,
	ElsewhereRunning,
	BgServer,
	AgentEngineCapabilities,
	RoomAttachMode,
} from "./protocol.js";
import { DEFAULT_PI_CAPABILITIES } from "./engine-capabilities.js";
import type {
	PluginToolEvent,
	PluginRunEvent,
	PluginConversationSnapshot,
	PluginAgentTool,
	PluginCommandDef,
	PluginConversationQuery,
	PluginChatRequest,
	PluginChatResult,
} from "./plugins.js";
import type { SchedulerStore } from "./scheduler-tasks.js";
import {
	ClientSession,
	QuiesceRejectedError,
	OFFLINE_ROW_TTL_MS,
	type Conversation,
	type SessionOwnerInfo,
	type ProjectRunnerInfo,
	type TakeoverPayload,
} from "./agent-service.js";
import { dispatchSharedConversationMessage as dispatchSharedConversationMessageImpl } from "./shared-conversation-dispatch.js";
import { resolveRoomAttachMode, type RoomAttachModeSource } from "./conversation-registry.js";
import { ConversationRoomHub } from "./conversation-room-hub.js";
import {
	findStreamingSessionOwner as findStreamingSessionOwnerImpl,
	hasStreamingElsewhere as hasStreamingElsewhereImpl,
	findSessionOwner as findSessionOwnerImpl,
	listProjectRunners as listProjectRunnersImpl,
	listExternalRunning as listExternalRunningImpl,
	listPeerStreamingConversations as listPeerStreamingConversationsImpl,
	steerElsewhere as steerElsewhereImpl,
	findConversationHome as findConversationHomeImpl,
	findSubagentOwner as findSubagentOwnerImpl,
	scheduledConversationFile as scheduledConversationFileImpl,
	releaseScheduledConversation as releaseScheduledConversationImpl,
	prepareBotSessionResume as prepareBotSessionResumeImpl,
	collectGlobalInteractions as collectGlobalInteractionsImpl,
} from "./external-running-index.js";
import {
	openSharedConversation as openSharedConversationImpl,
	tryAttachStreamingSession as tryAttachStreamingSessionImpl,
	subscribeSharedConversation as subscribeSharedConversationImpl,
	resumeSharedConversation as resumeSharedConversationImpl,
	releaseSharedClient as releaseSharedClientImpl,
	closeSharedConversation as closeSharedConversationImpl,
	sharedConversationTarget as sharedConversationTargetImpl,
	resolveSharedQuestion as resolveSharedQuestionImpl,
	resolveSharedToolApproval as resolveSharedToolApprovalImpl,
	type SharedConversationHost,
	type SharedViewerBinding,
} from "./daemon-shared-conversation.js";
import {
	readConversationForPlugins as readConversationForPluginsImpl,
	chatFromPlugin as chatFromPluginImpl,
	abortPluginRun as abortPluginRunImpl,
	completeForPlugins as completeForPluginsImpl,
	type PluginChatHost,
	type PluginLlmHost,
} from "./daemon-plugin-chat.js";
import {
	chatFromScheduler as chatFromSchedulerImpl,
	releaseSchedulerClient as releaseSchedulerClientImpl,
	type SchedulerHost,
} from "./daemon-scheduler.js";

const agentLog = createLogger("agent-service");

export class AgentService implements EngineService {
	static isPseudoClientId = isPseudoClientId;

	private sharedViewers = new Map<string, SharedViewerBinding<ClientSession>>();

	/**
	 * 进程级全局会话 Room 中枢（阶段 1）：惰性创建，使单测假体（不初始化非 Map 字段）也能直接使用。
	 * 持有 `ConversationRegistry` 并负责 Pi 活跃会话登记、viewSeq 透传与只读模式状态。
	 */
	private roomHubStore?: ConversationRoomHub;
	private get roomHub(): ConversationRoomHub {
		return (this.roomHubStore ??= new ConversationRoomHub(() => this.clients));
	}

	/** 共享会话模块的宿主上下文：登记簿与绑定表仍由本类持有。 */
	private get sharedHost(): SharedConversationHost<ClientSession> {
		return {
			clients: this.clients,
			sharedViewers: this.sharedViewers,
			sharedInteractionSinks: this.sharedInteractionSinks,
			globalInteractions: (excludeOwner) => this.globalInteractions(excludeOwner),
			openSharedConversation: (viewerClientId, ownerClientId, convId, send, options) =>
				this.openSharedConversation(viewerClientId, ownerClientId, convId, send, options),
			closeSharedConversation: (viewerClientId) => this.closeSharedConversation(viewerClientId),
			subscribeSharedConversation: (viewerClientId, binding) =>
				this.subscribeSharedConversation(viewerClientId, binding),
			sharedConversationTarget: (viewerClientId) => this.sharedConversationTarget(viewerClientId),
			onAutoReadOnlyReleased: (viewerClientId, roomId) => {
				const room = this.roomHub.registry.getRoom(roomId) ?? this.roomHub.findRoom({ conversationId: roomId });
				const nextMode: RoomAttachMode = room?.meta.defaultAttachMode ?? "rw";
				this.roomHub.setMode(room?.meta.roomId ?? roomId, viewerClientId, nextMode, "default");
				return nextMode;
			},
		};
	}

	/** 插件无头会话模块的宿主上下文。 */
	private get pluginChatHost(): PluginChatHost {
		return {
			clients: this.clients,
			isQuiesced: () => this.quiesced,
			attach: (clientId, send) => this.attach(clientId, send),
		};
	}

	/** 插件 LLM 补全模块的宿主上下文。 */
	private get pluginLlmHost(): PluginLlmHost {
		return { cwd: this.cwd, isQuiesced: () => this.quiesced, pluginClient: () => this.pluginClient() };
	}

	/** 定时任务模块的宿主上下文。 */
	private get schedulerHost(): SchedulerHost {
		return {
			clients: this.clients,
			disposingClients: this.disposingClients,
			isQuiesced: () => this.quiesced,
			attach: (clientId, send) => this.attach(clientId, send),
			pokeExternalRunning: (clientId) => this.pokeExternalRunning(clientId),
		};
	}

	openSharedConversation(
		viewerClientId: string,
		ownerClientId: string,
		convId: string,
		send: (message: ServerMessage) => void,
		options: { readOnly?: boolean; viewSeq?: number; modeSource?: RoomAttachModeSource } = {},
	): boolean {
		const hub = this.roomHub;
		const owner = this.clients.get(ownerClientId);
		const conv = owner?.getConversation?.(convId);
		const room = conv ? hub.registerConversation(ownerClientId, conv) : undefined;
		const mode: RoomAttachMode = options.readOnly === true ? "ro" : "rw";
		const modeSource: RoomAttachModeSource = options.modeSource ?? (mode === "ro" ? "manual" : "default");
		// 先登记附着状态：首帧 snapshot 在 impl 内同步发出时即可带上 viewSeq / origin / readOnly / subscriberCount
		if (room) hub.attachViewer(room.meta.roomId, viewerClientId, mode, send, options.viewSeq, modeSource);
		// 共享帧统一经中枢装饰：附着状态随后被 impl 内部关闭旧绑定时重建也能保持透传
		// 标记原始发送通道，保证 AgentService.detach 能正确比对并关闭旧连接绑定；
		// 每次重建共享绑定都基于 rawSend 重建一层薄包装，避免复用旧闭包里的过时 mode/viewSeq
		type TaggedSend = ((msg: ServerMessage) => void) & { __piOriginalSend?: (msg: ServerMessage) => void };
		const rawSend = (send as TaggedSend).__piOriginalSend ?? send;
		const decoratedSend: TaggedSend = Object.assign(
			(msg: ServerMessage): void => {
				// impl 内部会先关闭旧绑定并清理 viewer，若首帧同步发出时 viewer 已被清掉，
				// 先按本次目标 Room 与最新 mode 重新附着再装饰，保证首帧带 viewSeq / origin / readOnly / subscriberCount
				if (room && hub.viewerOf(viewerClientId)?.roomId !== room.meta.roomId) {
					hub.attachViewer(room.meta.roomId, viewerClientId, mode, decoratedSend, options.viewSeq, modeSource);
				}
				rawSend(hub.decorateFrame(viewerClientId, msg));
			},
			{ __piOriginalSend: rawSend },
		) as TaggedSend;
		const ok = openSharedConversationImpl(this.sharedHost, viewerClientId, ownerClientId, convId, decoratedSend, {
			readOnly: options.readOnly,
			modeSource,
		});
		if (!ok) {
			hub.registry.detach(viewerClientId);
			return false;
		}
		if (room) hub.attachViewer(room.meta.roomId, viewerClientId, mode, decoratedSend, options.viewSeq, modeSource);
		return true;
	}

	/** 若另一客户端正在流式输出目标会话，自动以共享/只读模式挂载并在对方回合结束后释放 */
	tryAttachStreamingSession(
		viewerClientId: string,
		sessionFile: string,
		send: (m: ServerMessage) => void,
		sessionId?: string,
	): boolean {
		return tryAttachStreamingSessionImpl(this.sharedHost, viewerClientId, sessionFile, send, sessionId);
	}

	/** 订阅共享会话帧（快照/增量透传 sharedConversation 身份，持续同屏不自动踢人） */
	private subscribeSharedConversation(viewerClientId: string, binding: SharedViewerBinding<ClientSession>): void {
		subscribeSharedConversationImpl(this.sharedHost, viewerClientId, binding);
	}

	private resumeSharedConversation(viewerClientId: string, send: (message: ServerMessage) => void): void {
		resumeSharedConversationImpl(this.sharedHost, viewerClientId, send);
	}

	private releaseSharedClient(client: ClientSession): void {
		releaseSharedClientImpl(this.sharedHost, client);
		// 宿主销毁后兜底清理 Room 附着状态：即使该客户端从未建立 sharedViewers 绑定，
		// 也要同步清掉 viewer 记录与订阅者，避免 subscriberCount 残留幽灵订阅、空闲 Room 无法回收。
		const clientId = client.clientId;
		if (clientId) this.roomHubStore?.detachViewer(clientId);
	}

	closeSharedConversation(viewerClientId: string): void {
		closeSharedConversationImpl(this.sharedHost, viewerClientId);
		// 解绑时同步清理 viewer 的 roomId/mode（保留最近 viewSeq），避免旧只读 Room 状态泄漏到普通/历史会话
		this.roomHub.detachViewer(viewerClientId);
	}

	/** 记录客户端最近一次携带的视图附着序号（服务端在快照/增量中回传）。 */
	recordViewSeq(viewerClientId: string, viewSeq: number | undefined): void {
		this.roomHub.recordViewSeq(viewerClientId, viewSeq);
	}

	/** 为快照/增量帧注入 viewSeq / origin / readOnly / subscriberCount。 */
	decorateRoomFrame(viewerClientId: string, msg: ServerMessage): ServerMessage {
		return this.roomHub.decorateFrame(viewerClientId, msg);
	}

	/** 查询本引擎当前是否存在匹配目标的活跃 Room / 会话（供跨引擎 attach_conversation 路由探测）。 */
	hasRoom(target: { conversationId?: string; roomId?: string; sessionFile?: string; sessionId?: string }): boolean {
		const hub = this.roomHub;
		hub.syncFromClients();
		return Boolean(
			hub.findRoom({
				conversationId: target.conversationId ?? target.roomId,
				sessionFile: target.sessionFile,
				sessionId: target.sessionId,
			}),
		);
	}

	/**
	 * 统一附着入口（全局会话模型）：按 conversationId → sessionFile → sessionId 定位活跃 Room，
	 * 命中后切到自己的会话或附着另一端/后台会话；均未命中但有 sessionFile/sessionId 时降级打开历史转录。
	 */
	async attachConversation(
		viewerClientId: string,
		target: {
			conversationId?: string;
			sessionFile?: string;
			sessionId?: string;
			owner?: string;
			mode?: RoomAttachMode;
			viewSeq?: number;
		},
		send: (msg: ServerMessage) => void,
	): Promise<boolean> {
		const hub = this.roomHub;
		// viewSeq 延后到真正 attachViewer 时写入，避免旧会话在途帧被提前打上新序号
		let conversationId = String(target.conversationId ?? "").trim();
		let sessionFile = String(target.sessionFile ?? "").trim();
		let sessionId = String(target.sessionId ?? "").trim();
		let peerOwner = String(target.owner ?? "").trim();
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
			} catch {}
			return false;
		};
		hub.syncFromClients();
		let room = hub.findRoom({ conversationId, sessionFile, sessionId });
		if (conversationId && peerOwner) {
			// 显式持有方优先（旧 open_shared_conversation 兼容入口按 owner + 局部会话 id 定位，避开同 id 撞车）
			const ownerCs = this.clients.get(peerOwner);
			const ownerConv = ownerCs?.getConversation?.(conversationId);
			if (ownerConv) room = hub.registerConversation(peerOwner, ownerConv);
		}
		if (!room && conversationId) {
			// 尚未登记或持有方为测试假体：直接按持有方会话定位并登记
			if (peerOwner) {
				const ownerCs = this.clients.get(peerOwner);
				const conv = ownerCs?.getConversation?.(conversationId);
				if (conv) room = hub.registerConversation(peerOwner, conv);
			}
			if (!room) {
				for (const [ownerId, cs] of this.clients) {
					const conv = cs?.getConversation?.(conversationId);
					if (conv) {
						room = hub.registerConversation(ownerId, conv);
						break;
					}
				}
			}
		}
		if (room) {
			const ownerId = room.payload?.ownerClientId ?? "";
			const convId = room.payload?.convId ?? room.meta.roomId;
			const owner = this.clients.get(ownerId);
			const conv = owner?.getConversation?.(convId);
			// 对端正在运行该会话时默认只读观战；空闲会话沿用 Room 默认模式
			const peerLive = Boolean(
				owner &&
				conv &&
				ownerId !== viewerClientId &&
				typeof owner.conversationStreaming === "function" &&
				owner.conversationStreaming(conv),
			);
			const peerBusy =
				peerLive ||
				Boolean(
					owner &&
					conv &&
					ownerId !== viewerClientId &&
					typeof owner.isConversationBusy === "function" &&
					owner.isConversationBusy(convId),
				);
			// 命中他端空闲 Room 但磁盘转录已被外部写入（如 pi-delegate 恢复写入）：
			// 仅在存在可降级定位参数（sessionFile/sessionId）且对端非忙碌时，先清理所有指向该旧 Room 的共享绑定，
			// 再驱逐陈旧 Room 并更新当前 viewer 的 viewSeq，落入下方 switchSession 从磁盘重载最新转录。
			if (
				owner &&
				conv &&
				ownerId !== viewerClientId &&
				!peerBusy &&
				typeof owner.isConversationTranscriptStale === "function" &&
				owner.isConversationTranscriptStale(convId)
			) {
				const fallbackFile = sessionFile || room.meta.sessionFile || "";
				const fallbackSid = sessionId || room.meta.driverSessionId || "";
				if (fallbackFile || fallbackSid) {
					sessionFile = fallbackFile;
					sessionId = fallbackSid;
					for (const [vid, binding] of this.sharedViewers) {
						if ((binding.owner === owner || binding.ownerClientId === ownerId) && binding.conversationId === convId) {
							this.closeSharedConversation(vid);
						}
					}
					this.closeSharedConversation(viewerClientId);
					hub.detachViewer(viewerClientId);
					if (typeof target.viewSeq === "number") hub.recordViewSeq(viewerClientId, target.viewSeq);
					agentLog.warn("stale_transcript_room_evicted", {
						roomId: room.meta.roomId,
						conversationId: convId,
						ownerId,
						sessionFile: sessionFile || undefined,
						sessionId: sessionId || undefined,
					});
					hub.registry.evictRoom(room.meta.roomId);
					room = undefined;
				}
			}
			if (room && owner && conv) {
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
				if (ownerId === viewerClientId) {
					// 自己的会话：解除共享绑定后直接切过去，快照回传 readOnly: false
					const viewerCs = this.clients.get(viewerClientId);
					if (!viewerCs)
						return fail("当前会话尚未就绪，请稍后重试", "Current session is not ready yet; try again shortly.");
					this.closeSharedConversation(viewerClientId);
					hub.attachViewer(room.meta.roomId, viewerClientId, mode, send, target.viewSeq, modeSource);
					try {
						const local = viewerCs.getConversation?.(convId);
						if (local) await viewerCs.switchConversation(convId);
						else {
							const file = room.meta.sessionFile ?? sessionFile;
							const sid = room.meta.driverSessionId ?? sessionId;
							if (file || sid) await viewerCs.switchSession(file ?? "", sid || undefined);
							else await viewerCs.switchConversation(convId);
						}
					} catch (err) {
						hub.registry.detach(viewerClientId);
						agentLog.warn("attach_switch_failed", {
							clientId: viewerClientId,
							convId,
							error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
						});
						return fail(
							`切换对话失败：${(err as Error).message}`,
							`Failed to switch conversation: ${(err as Error).message}`,
						);
					}
					return true;
				}
				// 另一端 / 后台会话：附着既有 Room（不新建第二份 runtime，不因流式结束自动踢人）
				const ok = this.openSharedConversation(viewerClientId, ownerId, convId, send, {
					readOnly: mode === "ro",
					viewSeq: target.viewSeq,
					modeSource,
				});
				if (!ok) return fail("共享对话不可用", "Shared conversation is unavailable.");
				return true;
			}
			if (room) {
				// 持有方已不存在：清掉陈旧 Room，继续走历史降级
				agentLog.warn("stale_room_evicted", {
					roomId: room.meta.roomId,
					conversationId: convId,
					ownerId,
				});
				hub.registry.evictRoom(room.meta.roomId);
				room = undefined;
			}
		}
		// 全进程均无活跃 Room：按 sessionFile / sessionId 平滑降级打开历史转录
		if (sessionFile || sessionId) {
			const viewerCs = this.clients.get(viewerClientId);
			if (viewerCs) {
				try {
					// 切换至本地历史转录前先解绑旧共享对话与旧 Room 附着，避免旧共享帧干扰且确保首帧正确注入新 viewSeq
					this.closeSharedConversation(viewerClientId);
					hub.detachViewer(viewerClientId);
					if (typeof target.viewSeq === "number") hub.recordViewSeq(viewerClientId, target.viewSeq);
					await viewerCs.switchSession(sessionFile, sessionId || undefined);
					// 仅登记本端刚打开的新会话，不整表 syncFromClients，避免把刚驱逐的他端陈旧 Room 复活回来
					const activeId = viewerCs.activeConversationId?.();
					const activeConv = activeId ? viewerCs.getConversation?.(activeId) : undefined;
					const reloadedRoom = activeConv ? hub.registerConversation(viewerClientId, activeConv) : undefined;
					if (reloadedRoom && reloadedRoom.payload?.ownerClientId === viewerClientId) {
						hub.attachViewer(
							reloadedRoom.meta.roomId,
							viewerClientId,
							target.mode ?? "rw",
							send,
							target.viewSeq,
							"manual",
						);
					}
					return true;
				} catch (err) {
					agentLog.warn("attach_session_open_failed", {
						clientId: viewerClientId,
						sessionFile: sessionFile || undefined,
						sessionId: sessionId || undefined,
						error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
					});
					return fail(`打开会话失败：${(err as Error).message}`, `Failed to open session: ${(err as Error).message}`);
				}
			}
		}
		return fail("目标会话不存在或已结束", "The target conversation no longer exists or has ended.");
	}

	/**
	 * 切换客户端在指定 Room 上的附着权限（rw ↔ ro）：同步共享绑定与订阅记录，并立即推送最新快照。
	 */
	setRoomMode(viewerClientId: string, roomId: string, mode: RoomAttachMode): boolean {
		if (!viewerClientId || (mode !== "rw" && mode !== "ro")) return false;
		const hub = this.roomHub;
		hub.syncFromClients();
		const targetRoom = hub.registry.getRoom(roomId) ?? hub.findRoom({ conversationId: roomId });
		const effectiveRoomId = targetRoom?.meta.roomId ?? roomId;
		// 共享绑定命中：按既有绑定重建共享会话（保持读写切换与首帧快照行为）
		const binding = this.sharedConversationTarget(viewerClientId);
		if (binding && (!targetRoom || binding.conversationId === effectiveRoomId)) {
			binding.readOnly = mode === "ro";
			binding.modeSource = "manual";
			const ok = this.openSharedConversation(
				viewerClientId,
				binding.ownerClientId,
				binding.conversationId,
				binding.send,
				{
					readOnly: binding.readOnly,
					modeSource: "manual",
				},
			);
			if (ok) return true;
		}
		// 未命中该 Room / 未订阅该 Room：直接返回 false，避免跨引擎路由被「恒 true」短路
		if (!targetRoom) return false;
		if (!hub.setMode(targetRoom.meta.roomId, viewerClientId, mode, "manual")) return false;
		const cs = this.clients.get(viewerClientId);
		if (cs) {
			const active = typeof cs.activeConversationId === "function" ? cs.activeConversationId() : undefined;
			if (!active || active === targetRoom.meta.roomId) {
				try {
					cs.flushSnapshot?.(true);
				} catch {}
			}
		}
		return true;
	}

	sharedConversationTarget(viewerClientId: string): SharedViewerBinding<ClientSession> | undefined {
		return sharedConversationTargetImpl(this.sharedHost, viewerClientId);
	}

	dispatchSharedConversationMessage(viewerClientId: string, message: ClientMessage): boolean {
		return dispatchSharedConversationMessageImpl(
			{
				sharedConversationTarget: (id) => this.sharedConversationTarget(id),
				closeSharedConversation: (id) => this.closeSharedConversation(id),
				openSharedConversation: (id, ownerId, convId, send, opts) =>
					this.openSharedConversation(id, ownerId, convId, send, opts),
				viewerConversation: (id, convId) => this.clients.get(id)?.getConversation(convId),
			},
			viewerClientId,
			message,
		);
	}

	async dismissConversation(
		requesterClientId: string,
		msg: { id: string; withFinishedSubagents?: boolean; force?: boolean; owner?: string },
	): Promise<boolean> {
		const requester = this.clients.get(requesterClientId);
		if (requester?.getConversation(msg.id)) {
			await requester.dismissConversation(msg.id, msg.withFinishedSubagents, msg.force);
			return true;
		}

		let ownerId = msg.owner;
		const owner = ownerId ? this.clients.get(ownerId) : undefined;
		const conv = owner?.getConversation(msg.id);

		// 跨端关闭必须带 owner 且 owner 确实持有它（issue #971）：
		// 以前 owner 失效就静默退回全局扫描，传错 owner 就会关掉另一个客户端的同 id 对话（`cN` 是局部 id）。
		// 下拉栏里本来总是带 owner，所以“找不到就直接拒”不损正常路径。
		if (!owner || !conv || !ownerId) {
			requester?.sendNotice({
				type: "notice",
				level: "warning",
				text: "该对话已关闭或不在指定页面（请刷新左栏后重试）",
				textEn: "That conversation is closed or not on the specified page (refresh the sidebar and retry)",
			});
			return false;
		}

		const isSharedExecution = isSharedExecutionClientId(ownerId);
		const isOffline = owner.sinkCount() === 0;

		// 子代理行是父对话的附属：只收掉这一行，不能把整个无人值守持有方（定时任务客户端）拆掉。
		if (conv.isSubagent) {
			if (owner.conversationStreaming(conv) && !msg.force) {
				requester?.sendNotice({
					type: "notice",
					level: "warning",
					text: `子代理「${conv.title}」仍在运行中，请先等待结束或点击强行关闭`,
					textEn: `Subagent "${conv.title}" is still running. Wait for it to finish or force dismiss.`,
				});
				return false;
			}
			await owner.dismissConversation(conv.id, msg.withFinishedSubagents, msg.force);
			this.pokeExternalRunning(ownerId);
			return true;
		}

		if (isSharedExecution || isOffline) {
			if (owner.conversationStreaming(conv) && !msg.force) {
				requester?.sendNotice({
					type: "notice",
					level: "warning",
					text: `对话「${conv.title}」仍在运行中，请先等待结束或点击强行关闭`,
					textEn: `Conversation "${conv.title}" is still running. Wait for it to finish or force dismiss.`,
				});
				return false;
			}
			if (owner.conversationStreaming(conv)) {
				await owner.abortConversation(conv);
			}
			for (const [viewerId, binding] of this.sharedViewers) {
				if (binding.owner === owner || binding.ownerClientId === ownerId) {
					this.closeSharedConversation(viewerId);
				}
			}
			// teardown 粒度（issue #971）：关一条对话不等于拆掉整个无人值守持有方。
			// 只有它手里就只有这一条对话时才整包 dispose（`activeConversations()` 只数流式，不能用）。
			const heldBefore = owner.conversationCount?.() ?? 1;
			await owner.dismissConversation(conv.id, msg.withFinishedSubagents, msg.force);
			if (heldBefore <= 1) {
				this.clients.delete(ownerId);
				this.roomHubStore?.onOwnerDisposed(ownerId);
				this.roomHubStore?.removeViewer(ownerId);
				await owner.dispose().catch((err) => {
					agentLog.warn("dismiss_owner_dispose_failed", {
						ownerId,
						error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
					});
				});
			}
			this.pokeExternalRunning(ownerId);
			requester?.sendNotice({
				type: "notice",
				level: "info",
				text: `已关闭并移出对话「${conv.title}」`,
				textEn: `Closed and dismissed conversation "${conv.title}"`,
			});
			return true;
		}

		await owner.dismissConversation(conv.id, msg.withFinishedSubagents, msg.force);
		this.pokeExternalRunning(ownerId);
		return true;
	}

	private offlineSince = new Map<string, number>();
	private offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private offlineEvictTimers = new Map<string, ReturnType<typeof setTimeout>>();
	/** 离线空闲会话自动回收 TTL（默认 30 分钟，可用 PI_WEB_OFFLINE_SESSION_TTL_MS 调整，0 禁用，C-02）。 */
	private offlineEvictTtlMs = (() => {
		const raw = process.env.PI_WEB_OFFLINE_SESSION_TTL_MS;
		if (raw === undefined) return 30 * 60_000;
		const parsed = Number(raw);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30 * 60_000;
	})();
	onToolEvent: ((ev: PluginToolEvent) => void) | undefined = undefined;
	toolGuard: ToolGuardHook | undefined = undefined;
	onRunEvent: ((ev: PluginRunEvent) => void) | undefined = undefined;
	onEngineConversations: ((clientId: string, conversations: ConversationSummary[]) => void) | undefined = undefined;
	onEngineClientDisposed: ((clientId: string) => void) | undefined = undefined;
	onNotificationEvent: MobileNotificationCallback | undefined = undefined;
	onConversationChanged: (() => void) | undefined = undefined;
	onClientModelChanged: ((snap: PluginConversationSnapshot) => void) | undefined = undefined;
	pluginToolsProvider: ((cwd?: string) => PluginAgentTool[]) | undefined = undefined;
	pluginCommandsProvider: (() => PluginCommandDef[]) | undefined = undefined;
	pluginBgTasksProvider: (() => BgServer[]) | undefined = undefined;
	pluginStopBgTask: ((taskId: string) => boolean) | undefined = undefined;
	schedulerStore: SchedulerStore | undefined = undefined;
	private clients = new Map<string, ClientSession>();
	/**
	 * 正在 dispose 的持有方（issue #975）：从调用 dispose 到它真正结束之间，
	 * 登记簿里仍留着它（否则这段时间打开同一对话会判成「无主」而多出第二个 writer）。
	 */
	private readonly disposingClients = new Set<string>();
	/**
	 * 正在过户的对话（issue #975）：过户是 `prepare → insert → commit → bind` 的多步异步协议，
	 * 没有互斥时两次并发请求（两页同时接管 / 重试双击）会各自 insert 同一个 conv 对象，
	 * 后一个改 `conv.id` 会把前一个刚接管的 runtime 关掉。
	 * key 用会话稳定身份而不是 `${owner}:${convId}`：窗口里 source/target 可能同时持有一份。
	 */
	private readonly takeoverFlights = new Map<string, Promise<void>>();
	private sharedInteractionSinks = new WeakMap<ClientSession, (msg: ServerMessage) => void>();

	private globalInteractions(excludeOwner?: ClientSession): Extract<ServerMessage, { type: "global_interactions" }> {
		return collectGlobalInteractionsImpl(this.clients, excludeOwner);
	}
	private claimStore: ClaimStore;
	private quiesced = false;
	private quiescedAt = 0;
	private socketCount = 0;
	private pending = new Map<string, Promise<ClientSession>>();
	private pendingDetaches = new Map<string, Set<(msg: ServerMessage) => void>>();
	private stateStore: ClientStateStore;
	onQuit: (() => boolean) | undefined = undefined;
	onClientCwdChanged: ((cwd: string, roots: string[]) => void) | undefined = undefined;

	constructor(
		private cwd: string,
		stateFile: string | ClientStateStore,
	) {
		this.stateStore = typeof stateFile === "string" ? new ClientStateStore(stateFile) : stateFile;
		this.claimStore = new ClaimStore(join(this.stateStore.dataDir, "claims.json"));
	}

	/** 异步预热状态缓存（由启动方在首个同步读取前 await）。 */
	async warmUp(): Promise<void> {
		await this.stateStore.warmUp();
	}

	private groupRouterModelRuntime: Promise<ModelRuntime> | undefined;

	async getGroupRouterModelRuntime(signal: AbortSignal): Promise<ModelRuntime> {
		signal.throwIfAborted();
		if (!this.groupRouterModelRuntime) {
			const agentDir = process.env.PI_CODING_AGENT_DIR ?? getAgentDir();
			this.groupRouterModelRuntime = ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
			})
				.then((runtime) => {
					// 已关闭服务商的模型一律不许连出去（群组路由也是真实请求）。
					wrapModelRuntimeWithProviderGuard(runtime, agentDir);
					return runtime;
				})
				.catch((error) => {
					this.groupRouterModelRuntime = undefined;
					throw error;
				});
		}
		const runtime = await this.groupRouterModelRuntime;
		signal.throwIfAborted();
		return runtime;
	}

	async listGroupRouterModels(signal: AbortSignal): Promise<import("./protocol.js").ModelInfo[]> {
		signal.throwIfAborted();
		const runtime = await this.getGroupRouterModelRuntime(signal);
		await runtime.refresh({ allowNetwork: false, signal });
		const agentDir = process.env.PI_CODING_AGENT_DIR ?? getAgentDir();
		const models = filterEnabledModels(await runtime.getAvailable(undefined, { signal }), agentDir);
		return models.map((model) => ({
			id: `${model.provider}/${model.id}`,
			name: model.name,
			provider: model.provider,
			reasoning: model.reasoning,
			vision: model.input?.includes("image") ?? false,
		}));
	}

	isQuiesced(): boolean {
		return this.quiesced;
	}

	quiesce(): void {
		this.quiesced = true;
		this.quiescedAt = Date.now();
	}

	unquiesce(): void {
		this.quiesced = false;
		this.quiescedAt = 0;
	}

	quiesceInfo(): { quiesced: boolean; quiescedSince?: number } {
		return this.quiesced ? { quiesced: true, quiescedSince: this.quiescedAt } : { quiesced: false };
	}

	hasStreamingElsewhere(excludeClientId: string): boolean {
		return hasStreamingElsewhereImpl(this.clients, excludeClientId);
	}

	async prepareBotSessionResume(targetPath: string, excludeClientId: string): Promise<void> {
		return prepareBotSessionResumeImpl(this.clients, targetPath, excludeClientId, isBotExecutionRegistered);
	}

	private isPiElsewhereEnabled(): boolean {
		// 生产环境 stateStore 恒存在，按设置取值；无 stateStore（如单测假体）时默认放行，避免「别处运行中」整表被门控吞掉
		return this.stateStore ? Boolean(this.stateStore.getSettingsSnapshot("").piElsewhereEnabled) : true;
	}

	findSessionOwner(targetPath: string, excludeClientId: string): SessionOwnerInfo | null {
		return findSessionOwnerImpl(this.clients, this.isPiElsewhereEnabled(), targetPath, excludeClientId);
	}

	async steerElsewhere(
		excludeClientId: string,
		id: string,
		text: string,
	): Promise<{ ok: boolean; error?: string } | undefined> {
		return steerElsewhereImpl(this.clients, excludeClientId, id, text);
	}

	/**
	 * 把一段文字投进「任务当时那条对话」（#959）。
	 *
	 * 寻址只认**持久身份**：转录文件（`sessionFile`）。顺序是
	 * ① 全库找这条转录的活持有者 → ② 没有持有者就按转录**恢复**一个持有者再投 →
	 * ③ 都不行才如实失败。**不**换成其它对话：那是换了一个实体，不是回落。
	 *
	 * 投递一律走 `steerOwnConversation`（#929 唯一出门）：门关着 = 入队，不是失败。
	 * 所以这里只有「找到/恢复不了」一种失败，不会把一次压缩窗口当成对话没了。
	 */
	async wakeConversation(
		id: string,
		text: string,
		opts?: { sessionFile?: string; cwd?: string; taskId?: string },
	): Promise<{
		ok: boolean;
		conversationId?: string;
		sessionFile?: string;
		clientId?: string;
		/** true = 这次是按转录恢复出持有方（原对话当时没打开）。 */
		resumed?: boolean;
		error?: string;
	}> {
		const wantFile = String(opts?.sessionFile ?? "").trim();
		const wantCwd = String(opts?.cwd ?? "").trim();
		if ((!id && !wantFile) || !text.trim()) return { ok: false, error: "唤醒目标或文本为空" };
		if (this.quiesced) return { ok: false, error: "服务器正忙（quiesced），请稍后重试" };

		if (wantFile) {
			const live = await this.steerIntoTranscript(wantFile, text);
			if (live) return live;
			// 没有活持有者：按转录恢复一个持有者再投（服务重启 / 标签页被收起 / LRU 驱逐都走这条）。
			return this.wakeByResumingTranscript(wantFile, text, String(opts?.taskId ?? ""));
		}

		// 老任务只存了运行时 id（新任务都存 sessionFile）：先收齐候选，**只有一个才投**。
		// c1/c2 是每个客户端各自的序号，两个客户端很可能各有一个 c2——猜一个就是把报告投进别人的对话。
		const cands: { clientId: string; cs: ClientSession; conv: Conversation }[] = [];
		for (const [clientId, cs] of this.clients) {
			try {
				const conv = cs.getConversation(id);
				if (!conv?.session) continue;
				if (wantCwd && !sameCwd(conv.cwd, wantCwd)) continue;
				cands.push({ clientId, cs, conv });
			} catch {}
		}
		if (cands.length === 0) return { ok: false, error: `目标对话不在运行中，且没有可恢复的转录地址：${id}` };
		if (cands.length > 1) {
			return {
				ok: false,
				error: `目标对话 id「${id}」在本进程内有 ${cands.length} 个同名候选（老任务没记录转录），无法安全投递`,
			};
		}
		const only = cands[0]!;
		const r = await only.cs.steerOwnConversation(only.conv.id, text);
		if (!r?.ok) return { ok: false, error: r?.error ?? "对话无法接收消息" };
		only.cs.flushSnapshot();
		return {
			ok: true,
			conversationId: only.conv.id,
			sessionFile: this.sessionFileOf(only.conv),
			clientId: only.clientId,
		};
	}

	private sessionFileOf(conv: Conversation): string | undefined {
		try {
			const file = String(conv.session.sessionFile ?? "");
			return file ? resolve(file) : undefined;
		} catch {
			return undefined;
		}
	}

	/** 找到这条转录此刻的活持有者就投进去；没有持有者返回 undefined（让上层去恢复）。 */
	private async steerIntoTranscript(
		file: string,
		text: string,
	): Promise<
		| {
				ok: boolean;
				conversationId?: string;
				sessionFile?: string;
				clientId?: string;
				resumed?: boolean;
				error?: string;
		  }
		| undefined
	> {
		let abs: string;
		try {
			abs = resolve(file);
		} catch {
			return undefined;
		}
		// 同一份转录全库只有一个持有者（打开路径也靠这一个判定放手），所以这里只问一次。
		const owner = this.findSessionOwner(abs, "");
		if (!owner) return undefined;
		const cs = this.clients.get(owner.clientId);
		if (!cs) return undefined;
		const r = await cs.steerOwnConversation(owner.convId, text);
		if (!r) return undefined;
		if (!r.ok) return { ok: false, error: r.error ?? "对话无法接收消息" };
		cs.flushSnapshot();
		return { ok: true, conversationId: owner.convId, sessionFile: abs, clientId: owner.clientId };
	}

	/**
	 * 按转录恢复一个持有者再投递。
	 *
	 * 用 `scheduler:wake-<taskId>` 这个后台持有方（与无人值守持有方同族）：
	 * - 用户从历史/面板把这条对话当普通对话打开时，`releaseScheduledConversation` 会让它放手，
	 *   不会出现两个 writer 抢同一份转录；
	 * - 保活到任务被取消（`releaseSchedulerClient`）或服务重启，下一轮触发直接命中它、不再重复恢复。
	 */
	private async wakeByResumingTranscript(
		file: string,
		text: string,
		taskId: string,
	): Promise<{
		ok: boolean;
		conversationId?: string;
		sessionFile?: string;
		clientId?: string;
		resumed?: boolean;
		error?: string;
	}> {
		const safe = String(taskId || "wake").replace(/[^A-Za-z0-9_-]/g, "") || "wake";
		const clientId = `scheduler:wake-${safe}`;
		let abs: string;
		try {
			abs = resolve(file);
		} catch {
			return { ok: false, error: `转录路径无法解析：${file}` };
		}
		let cs: ClientSession;
		try {
			cs = await this.attach(clientId, () => {});
		} catch (err) {
			return { ok: false, error: `无法为这条对话建立持有方：${(err as Error).message}` };
		}
		// attach 期间用户可能刚把这条对话打开：再瞄一眼，有持有者就投给它，别抢。
		const raced = await this.steerIntoTranscript(abs, text);
		if (raced) return raced;
		// 工作目录由转录头决定（`switchSession` 自己会按记录里的 cwd 建 runtime），不在这里推。
		try {
			if (!cs.findConversationBySessionFile(abs)) await cs.switchSession(abs);
		} catch (err) {
			return { ok: false, error: `转录无法恢复：${(err as Error).message}` };
		}
		const conv = cs.findConversationBySessionFile(abs);
		if (!conv) return { ok: false, error: "转录无法恢复（会话目录里没有这份记录，或已被移走）" };
		const r = await cs.steerOwnConversation(conv.id, text);
		if (!r?.ok) return { ok: false, error: r?.error ?? "恢复后的对话仍无法接收消息" };
		cs.flushSnapshot();
		return { ok: true, conversationId: conv.id, sessionFile: abs, clientId, resumed: true };
	}

	resolveSharedQuestion(
		viewerId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean {
		return resolveSharedQuestionImpl(this.sharedHost, viewerId, id, answers, cancelled, cancelReason);
	}

	resolveGlobalQuestion(id: string, answers: QuestionAnswer[], cancelled?: boolean, cancelReason?: string): boolean {
		for (const client of this.clients.values()) {
			if (client.interaction.resolveQuestion?.(id, answers, cancelled, cancelReason)) {
				return true;
			}
		}
		return false;
	}

	resolveSharedToolApproval(
		viewerId: string,
		...args: Parameters<NonNullable<NonNullable<ClientSession["goals"]>["resolveToolApproval"]>>
	): boolean {
		return resolveSharedToolApprovalImpl(this.sharedHost, viewerId, args);
	}

	// #959：「同项目最活跃对话」回落已删。它不是回落，是换了一个实体：
	// 把报告投进用户恰好在聊的另一条对话。原对话不可达时的正确做法只有两种——
	// 「按转录恢复」或「如实失败 + 后台执行」，都在 `wakeConversation` 里。

	listProjectRunners(cwd: string, excludeClientId: string): ProjectRunnerInfo[] {
		return listProjectRunnersImpl(this.clients, cwd, excludeClientId);
	}

	findConversationHome(sdkSession: AgentSession): { session: ClientSession; convId: string } | undefined {
		return findConversationHomeImpl(this.clients, sdkSession);
	}

	findSubagentOwner(convId: string): { session: ClientSession; convId: string } | undefined {
		return findSubagentOwnerImpl(this.clients, convId);
	}

	refreshAllConversationLists(): void {
		this.notifyExternalRunning("");
	}

	listExternalRunning(excludeClientId: string): ElsewhereRunning[] {
		return listExternalRunningImpl(
			this.clients,
			this.offlineSince,
			this.isPiElsewhereEnabled(),
			OFFLINE_ROW_TTL_MS,
			excludeClientId,
		);
	}

	listPeerStreamingConversations(excludeClientId: string) {
		return listPeerStreamingConversationsImpl(this.clients, this.isPiElsewhereEnabled(), excludeClientId);
	}

	private armOfflineRowExpiry(clientId: string, cs: ClientSession): void {
		if (OFFLINE_ROW_TTL_MS <= 0) return;
		const prev = this.offlineTimers.get(clientId);
		if (prev) clearTimeout(prev);
		let activity = 0;
		try {
			activity = cs.latestActivity();
		} catch {
			activity = 0;
		}
		const since = Math.max(this.offlineSince.get(clientId) ?? 0, activity || 0);
		const delay = Math.max(1_000, since + OFFLINE_ROW_TTL_MS - Date.now() + 1_000);
		const timer = setTimeout(() => {
			this.offlineTimers.delete(clientId);
			if (this.clients.get(clientId) === cs && !AgentService.isPseudoClientId(clientId) && cs.sinkCount() === 0) {
				this.notifyExternalRunning(clientId);
			}
		}, delay);
		timer.unref?.();
		this.offlineTimers.set(clientId, timer);
	}

	/** 离线空闲会话 TTL 回收（C-02）：sinkCount===0 且无活跃后台工作超过 TTL 后自动 dispose 释放内存与定时器。 */
	private armOfflineSessionEviction(clientId: string, cs: ClientSession, deadlineMs?: number): void {
		const ttl = this.offlineEvictTtlMs;
		if (ttl <= 0) return;
		const prev = this.offlineEvictTimers.get(clientId);
		if (prev) clearTimeout(prev);
		const targetAt = deadlineMs ?? Date.now() + ttl;
		// 使用 armDelay 分片，避免 PI_WEB_OFFLINE_SESSION_TTL_MS 超过 6h / 32 位上限时触发定时器溢出
		const chunkMs = armDelay(targetAt, Date.now());
		const timer = setTimeout(() => {
			this.offlineEvictTimers.delete(clientId);
			if (this.clients.get(clientId) !== cs) return;
			if (AgentService.isPseudoClientId(clientId) || isBotExecutionRegistered(clientId)) return;
			if (cs.sinkCount() > 0) return;
			if (Date.now() + 50 < targetAt) {
				this.armOfflineSessionEviction(clientId, cs, targetAt);
				return;
			}
			let busy = false;
			try {
				busy =
					typeof cs.hasActiveBackgroundWork === "function"
						? cs.hasActiveBackgroundWork()
						: cs.activeConversations() > 0;
			} catch {
				busy = true;
			}
			if (busy) {
				// 仍有后台流式/压缩/子代理任务在运行：绝不误杀，延迟下一轮复查
				this.armOfflineSessionEviction(clientId, cs);
				return;
			}
			this.clients.delete(clientId);
			this.roomHubStore?.onOwnerDisposed(clientId);
			this.roomHubStore?.removeViewer(clientId);
			this.offlineSince.delete(clientId);
			const rowTimer = this.offlineTimers.get(clientId);
			if (rowTimer) {
				clearTimeout(rowTimer);
				this.offlineTimers.delete(clientId);
			}
			agentLog.info("offline_session_evicted", { clientId });
			void cs.dispose().catch((err) => {
				agentLog.warn("offline_session_dispose_failed", {
					clientId,
					error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
				});
			});
			this.onEngineClientDisposed?.(clientId);
			this.notifyExternalRunning(clientId);
		}, chunkMs);
		timer.unref?.();
		this.offlineEvictTimers.set(clientId, timer);
	}

	private clearOfflineRows(clientId: string): void {
		const had = this.offlineSince.delete(clientId);
		const timer = this.offlineTimers.get(clientId);
		if (timer) {
			clearTimeout(timer);
			this.offlineTimers.delete(clientId);
		}
		const evictTimer = this.offlineEvictTimers.get(clientId);
		if (evictTimer) {
			clearTimeout(evictTimer);
			this.offlineEvictTimers.delete(clientId);
		}
		if (had) this.pokeExternalRunning(clientId);
	}

	releaseSchedulerClient(taskId: string): void {
		releaseSchedulerClientImpl(this.schedulerHost, taskId);
	}

	/** 定时任务那条对话的转录文件（活会话在内存里时才能解析）。 */
	scheduledConversationFile(ownerClientId: string, convId: string): string | undefined {
		return scheduledConversationFileImpl(this.clients, ownerClientId, convId);
	}

	/**
	 * 用户要把定时任务的对话当普通对话打开：先让后台持有方放手（关掉这条对话的 runtime），
	 * 否则两个 writer 抢同一份转录。正在跑的回合不抢（返回 false，让调用方拒绝打开）。
	 * 转录留在盘上；后台任务下一次触发会开一条新会话（不再写入已归用户的这份）。
	 */
	async releaseScheduledConversation(ownerClientId: string, convId: string): Promise<boolean> {
		return releaseScheduledConversationImpl(this.clients, ownerClientId, convId);
	}

	pokeExternalRunning(excludeClientId: string): void {
		const offlineCs = this.clients.get(excludeClientId);
		if (offlineCs && !AgentService.isPseudoClientId(excludeClientId) && offlineCs.sinkCount() === 0) {
			this.armOfflineRowExpiry(excludeClientId, offlineCs);
		}
		this.notifyExternalRunning(excludeClientId);
	}

	private notifyExternalRunning(excludeClientId: string): void {
		for (const [clientId, cs] of this.clients) {
			if (clientId === excludeClientId) continue;
			try {
				cs.refreshExternalRunning();
			} catch {}
		}
	}

	notifyClientsExcept(
		excludeClientId: string,
		msg: { type: "notice"; level: "info" | "warning" | "error"; text: string; textEn?: string },
	): void {
		for (const [clientId, cs] of this.clients) {
			if (clientId === excludeClientId) continue;
			try {
				cs.sendNotice(msg);
			} catch {}
		}
	}

	activeConversations(): number {
		let n = 0;
		for (const cs of this.clients.values()) n += cs.activeConversations();
		return n;
	}

	pendingMessages(): number {
		let n = 0;
		for (const cs of this.clients.values()) n += cs.pendingMessages();
		return n;
	}

	readConversationForPlugins(opts?: PluginConversationQuery): PluginConversationSnapshot | null {
		return readConversationForPluginsImpl(this.clients, opts);
	}

	async chatFromPlugin(pluginId: string, req: PluginChatRequest): Promise<PluginChatResult> {
		return chatFromPluginImpl(this.pluginChatHost, pluginId, req);
	}

	async abortPluginRun(runId: string): Promise<{ ok: boolean; error?: string }> {
		return abortPluginRunImpl(this.clients, runId);
	}

	async chatFromScheduler(task: {
		id: string;
		name?: string;
		cwd: string;
		prompt: string;
		model?: string;
		thinkingLevel?: string;
	}): Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }> {
		return chatFromSchedulerImpl(this.schedulerHost, task);
	}

	async completeForPlugins(
		pluginId: string,
		req: { prompt?: string; system?: string; model?: string; maxChars?: number; timeoutMs?: number },
	): Promise<{
		ok: boolean;
		text?: string;
		model?: string;
		usage?: { input: number; output: number };
		error?: string;
	}> {
		return completeForPluginsImpl(this.pluginLlmHost, pluginId, req);
	}

	noteSocketOpen(): void {
		this.socketCount += 1;
	}
	noteSocketClose(): void {
		this.socketCount = Math.max(0, this.socketCount - 1);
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
			version: VERSION,
			cwd: this.cwd,
			...this.quiesceInfo(),
			connectedClients: this.socketCount,
			activeConversations: this.activeConversations(),
			pendingMessages: this.pendingMessages(),
			service: toServiceInfo(launchOrigin()),
		};
	}

	private findAdoptableOrphan(excludeClientId: string): { oldId: string; cs: ClientSession } | null {
		const cands: OrphanCandidate[] = [];
		for (const [id, cs] of this.clients) {
			if (id === excludeClientId) continue;
			const pseudo = isOrphanAdoptionExcludedClientId(id);
			let live = false;
			let streaming = 0;
			let adoptable = false;
			let activity = 0;
			try {
				live = cs.sinkCount() > 0;
			} catch {
				live = false;
			}
			if (!pseudo && !live) {
				try {
					streaming = cs.activeConversations();
				} catch {
					streaming = 0;
				}
				try {
					adoptable = cs.hasAdoptableContent();
				} catch {
					adoptable = false;
				}
				try {
					activity = cs.latestActivity();
				} catch {
					activity = 0;
				}
			}
			cands.push({ id, live, pseudo, streaming, adoptable, activity });
		}
		const picked = pickAdoptableOrphan(cands);
		if (!picked) return null;
		const cs = this.clients.get(picked);
		return cs ? { oldId: picked, cs } : null;
	}

	private wireClient(cs: ClientSession, clientId: string): void {
		if (isSharedExecutionClientId(clientId) && !this.sharedInteractionSinks.has(cs)) {
			const relay = (msg: ServerMessage): void => {
				if (
					msg.type !== "question_pending" &&
					msg.type !== "question_queue" &&
					msg.type !== "question_retracted" &&
					msg.type !== "tool_approval_pending" &&
					msg.type !== "tool_approval_resolved"
				)
					return;
				const interactions = this.globalInteractions();
				for (const [viewerId, viewer] of this.clients) {
					if (!isSharedExecutionClientId(viewerId)) {
						if (msg.type !== "question_queue") viewer.emitSharedInteraction({ ...msg, owner: clientId, global: true });
						viewer.emitSharedInteraction(interactions);
					}
				}
			};
			this.sharedInteractionSinks.set(cs, relay);
			cs.attachSink(relay);
		}
		cs.prepareBotSessionResume = (targetPath) => this.prepareBotSessionResume(targetPath, clientId);
		cs.findSessionOwner = (targetPath) => this.findSessionOwner(targetPath, clientId);
		cs.takeOverConversationElsewhere = (ownerId, convId) => this.takeOverConversation(clientId, ownerId, convId);
		cs.hasStreamingElsewhere = () => this.hasStreamingElsewhere(clientId);
		cs.listProjectRunners = (cwd) => this.listProjectRunners(cwd, clientId);
		cs.getClaimStore = () => this.claimStore;
		cs.findConversationHome = (sdkSession) => this.findConversationHome(sdkSession);
		cs.findSubagentOwner = (convId) => this.findSubagentOwner(convId);
		cs.allSubagentSessions = () => [...this.clients.values()];
		cs.listExternalRunning = () => this.listExternalRunning(clientId);
		cs.listPeerStreamingConversations = () => this.listPeerStreamingConversations(clientId);
		cs.notifyExternalClients = (msg) => this.notifyClientsExcept(clientId, msg);
		cs.onRunningChanged = () => this.pokeExternalRunning(clientId);
		cs.onLocalConversations = (conversations) => this.onEngineConversations?.(clientId, conversations);
		cs.steerConversationElsewhere = (id, text) => this.steerElsewhere(clientId, id, text);
		cs.releaseSchedulerConversation = (ownerId, convId) => this.releaseScheduledConversation(ownerId, convId);
		cs.schedulerStore = this.schedulerStore;
	}

	async takeOverConversation(targetId: string, ownerId: string, convId: string): Promise<void> {
		const target = this.clients.get(targetId);
		if (!target) return;
		// 同一会话的过户串行化（issue #975）：并发第二次直接告「正在接管中」，
		// 不再让两个请求各自 insert 同一对象（会把对方刚接管的 runtime 关掉）。
		const flightKey = this.takeoverFlightKey(ownerId, convId);
		if (flightKey && this.takeoverFlights.has(flightKey)) {
			target.sendNotice({
				type: "notice",
				level: "info",
				text: "这条对话正在接管中，请稍候（不要重复点击）。",
				textEn: "This conversation is already being taken over; please wait (do not click again).",
			});
			return;
		}
		if (flightKey) this.takeoverFlights.set(flightKey, Promise.resolve());
		try {
			await this.runTakeOverConversation(target, targetId, ownerId, convId);
		} finally {
			if (flightKey) this.takeoverFlights.delete(flightKey);
		}
	}

	/** 过户互斥键：优先用会话稳定身份（跨 remap 不变），拿不到再退化到 owner+id。 */
	private takeoverFlightKey(ownerId: string, convId: string): string {
		const source = this.clients.get(ownerId);
		const conv = source?.getConversation?.(convId);
		if (conv) {
			try {
				return conversationIdentity(conv);
			} catch {}
		}
		return `${ownerId}:${convId}`;
	}

	private async runTakeOverConversation(
		target: ClientSession,
		targetId: string,
		ownerId: string,
		convId: string,
	): Promise<void> {
		const fail = (text: string, textEn: string): void => {
			target.sendNotice({ type: "notice", level: "warning", text, textEn });
		};
		if (!ownerId || !convId) {
			fail("过户目标不明确（缺 owner/id），请重试", "Takeover target unclear (missing owner/id), please retry.");
			return;
		}
		if (ownerId === targetId) {
			try {
				await target.switchConversation(convId);
			} catch {}
			return;
		}
		if (ownerId.startsWith("scheduler:")) {
			fail(
				"定时任务会话不支持过户 —— 报告会自动落回绑定的对话，可在后台任务面板查看进度",
				"Scheduler sessions cannot be taken over — reports are saved to the bound conversation automatically; check progress in the Background Tasks panel.",
			);
			return;
		}
		const source = this.clients.get(ownerId);
		if (!source) {
			fail("对方会话已不存在，可从历史对话里直接打开", "The source session is gone; reopen it from History instead.");
			target.refreshExternalRunning();
			return;
		}
		const briefs = source.takeoverBriefs();
		const main = briefs.find((b) => b.id === convId);
		if (!main) {
			fail(
				"对方已经没有这条对话（刚结束或被关闭），左栏稍后自动刷新",
				"That conversation is gone on the other side; the list refreshes shortly.",
			);
			target.refreshExternalRunning();
			return;
		}
		if (main.isSubagent) {
			fail(
				"只能过户主对话（子代理随主对话一起搬）",
				"Only main conversations can be taken over (subagents move with their parent).",
			);
			return;
		}
		const moveIds = [convId, ...collectSubagentDescendantIds(briefs, convId)];
		const moveSet = new Set(moveIds);
		const movedMains = briefs.filter((b) => moveSet.has(b.id) && !b.isSubagent && !b.isEphemeral).length;
		const openInProject =
			target.takeoverBriefs().filter((b) => b.cwd === main.cwd && !b.isSubagent && !b.isEphemeral).length + movedMains;
		const maxOpenConversations = getMaxOpenConversations();
		if (openInProject > maxOpenConversations) {
			fail(
				`目标项目运行的对话已达上限（${maxOpenConversations} 个），请先移出不需要的对话（打开后离开不继续对话即移出；钉住的对话需先取消钉住）`,
				`This project already has the max open conversations (${maxOpenConversations}). Open one and leave it (without continuing) to remove it from the list; pinned chats must be unpinned first.`,
			);
			return;
		}
		try {
			// 交接顺序：prepare（保留来源持有权）→ insert（目标接管）→ commit（摘掉来源）。
			// 中间不得出现「两边都不持有」的真空：在飞工具调用靠 session→conversation 反查归属，
			// 真空里会判「Calling conversation is no longer available」把整个工具调用弄死。
			const prepared = await source.prepareTakeoverConversations(moveIds);
			if (!prepared.ok) {
				fail(
					prepared.reason === "empty"
						? "对方会话只剩这一条对话且服务排空中，稍后再试"
						: "对方已经没有这条对话（刚结束或被关闭），左栏稍后自动刷新",
					prepared.reason === "empty"
						? "The source session only has this conversation and the server is draining; try later."
						: "That conversation is gone on the other side; the list refreshes shortly.",
				);
				if (prepared.reason === "missing") target.refreshExternalRunning();
				return;
			}
			const payload = prepared.payload;
			let newMainId: string;
			try {
				if (process.env.PI_WEB_TEST_TAKEOVER_FAIL_INSERT === "1") throw new Error("injected takeover insert failure");
				newMainId = target.insertTakeoverConvs(payload);
				source.commitTakeoverRemoval(payload);
				await target.switchConversation(newMainId);
				await target.bindSession();
			} catch (err) {
				const where = await this.returnTakeoverPayload(source, target, payload);
				console.error("[takeover] insert/activate failed, payload returned to", where, err);
				if (where === "source") {
					source.sendNotice({
						type: "notice",
						level: "info",
						text: `对方的过户未完成，「${main.title}」已退回本页，可直接继续。`,
						textEn: `The takeover did not complete on the other side — "${main.title}" is back on this page.`,
					});
				}
				fail(
					where === "source"
						? `过户失败（${(err as Error).message}）——对话已退回原页面，可直接重试`
						: `过户失败（${(err as Error).message}）——对话留在本页运行列表里，刷新即可继续`,
					where === "source"
						? `Takeover failed (${(err as Error).message}) — the conversation is back on the source page; retry there.`
						: `Takeover failed (${(err as Error).message}) — the conversation is kept in this page's running list; refresh to pick it up.`,
				);
				return;
			}
			source.sendNotice({
				type: "notice",
				level: "info",
				text: `「${main.title}」已过户到另一处接管，本页不再持有它。`,
				textEn: `"${main.title}" was taken over by another page and is no longer held here.`,
			});
			target.sendNotice({
				type: "notice",
				level: "info",
				text: `已将「${main.title}」过户到当前页面，可直接继续查看与操作。`,
				textEn: `"${main.title}" was moved to this page — pick up right where it left off.`,
			});
		} catch (err) {
			fail(`过户失败：${(err as Error).message}`, `Takeover failed: ${(err as Error).message}`);
		}
	}

	private async returnTakeoverPayload(
		source: ClientSession,
		target: ClientSession,
		payload: TakeoverPayload,
	): Promise<"source" | "target"> {
		target.reclaimTakeoverConvs(payload);
		try {
			// 回退时来源可能仍持有原始的这几个 conv 对象（insert 失败、commit 未跑）——
			// 那就直接切回去，别再 insert 一次：insert 遇到同 id 会重编 id，反而多出一条重复对话。
			// 但 prepare 已把挂起问卷/页面调用/审批摘进 payload，且 reclaim 可能清掉 home，
			// 必须走与 insert 共用的恢复方法把挂起交互与 home 映射原样还回来源页。
			const stillOwned = payload.convs.every((conv) => source.ownsConversation(conv));
			let mainId: string;
			if (stillOwned) {
				mainId = (payload.convs.find((c) => !c.isSubagent) ?? payload.convs[0])?.id ?? "";
				source.restoreTakeoverState(payload, mainId);
			} else {
				mainId = source.insertTakeoverConvs(payload);
			}
			await source.switchConversation(mainId);
			await source.bindSession();
			return "source";
		} catch (err) {
			console.error("[takeover] rollback to source failed:", err);
			try {
				target.insertTakeoverConvs(payload);
			} catch {}
			return "target";
		}
	}

	async peekElsewhereQuestion(targetId: string, ownerId: string, convId: string): Promise<void> {
		const target = this.clients.get(targetId);
		if (!target) return;
		const fail = (text: string, textEn: string): void => {
			target.sendNotice({ type: "notice", level: "warning", text, textEn });
		};
		if (!ownerId || !convId) {
			fail("问卷目标不明确（缺 owner/id），请重试", "Question target unclear (missing owner/id), please retry.");
			return;
		}
		if (ownerId === targetId) return;
		if (AgentService.isPseudoClientId(ownerId)) {
			fail(
				"定时任务/插件会话的问卷不支持跨页作答 —— 报告会自动落回绑定的对话，可在后台任务面板查看进度",
				"Scheduler/plugin session questions cannot be answered cross-page — reports are saved to the bound conversation automatically; check progress in the Background Tasks panel.",
			);
			return;
		}
		const source = this.clients.get(ownerId);
		const q = source?.peekPendingQuestion(convId);
		if (!q) {
			fail(
				"那张问卷已不在（对方刚回答/取消或对话已结束）",
				"That question is gone (just answered/cancelled there, or the run ended).",
			);
			target.refreshExternalRunning();
			return;
		}
		target.pushElsewhereQuestion(ownerId, convId, q);
	}

	async answerElsewhereQuestion(
		targetId: string,
		ownerId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<void> {
		const target = this.clients.get(targetId);
		if (!target) return;
		let source = ownerId ? this.clients.get(ownerId) : undefined;
		let ok = source ? (source.interaction.resolveQuestion?.(id, answers, cancelled, cancelReason) ?? false) : false;
		if (!ok) {
			for (const candidate of this.clients.values()) {
				if (candidate !== source && candidate.interaction.resolveQuestion?.(id, answers, cancelled, cancelReason)) {
					ok = true;
					break;
				}
			}
		}
		if (!ok) {
			target.sendNotice({
				type: "notice",
				level: "warning",
				text: "那张问卷已不在（对方刚回答/取消或对话已结束），你的回答没有送出",
				textEn:
					"That question is gone (just answered/cancelled there, or the run ended) — your answer was not delivered.",
			});
			target.refreshExternalRunning();
		}
	}

	async navigateQuestion(targetId: string, id: string): Promise<void> {
		const target = this.clients.get(targetId);
		if (!target) return;
		// 本页自己的问卷（包括其他项目里的对话）直接切：不需要过户，也不需要 cwd 相等；
		// switchConversation 会一并切换工作区。cwd 相等只约束跨页过户。
		const local = target.getQuestionNavigation(id);
		if (local) {
			await target.switchConversation(local.conversationId);
			return;
		}
		for (const [ownerId, source] of this.clients) {
			if (source === target || AgentService.isPseudoClientId(ownerId)) continue;
			const request = source.getQuestionNavigation(id);
			if (!request || resolve(request.cwd) !== resolve(target.cwd)) continue;
			await this.takeOverConversation(targetId, ownerId, request.rootConversationId);
			const moved = target.getQuestionNavigation(id);
			if (moved) await target.switchConversation(moved.conversationId);
			return;
		}
		target.sendNotice({
			type: "notice",
			level: "warning",
			text: "问卷已结束，无法定位来源",
			textEn: "The question has ended; its source is no longer available.",
		});
	}

	async attach(
		clientId: string,
		send: (msg: ServerMessage) => void,
		sendShared: (msg: ServerMessage) => void = send,
	): Promise<ClientSession> {
		let cs = this.clients.get(clientId);
		let autoWatchStreaming: SessionOwnerInfo | null = null;
		if (!cs) {
			const inflight = this.pending.get(clientId);
			if (inflight) {
				cs = await inflight;
			} else {
				const orphan = isOrphanAdoptionExcludedClientId(clientId) ? null : this.findAdoptableOrphan(clientId);
				if (orphan) {
					this.clients.delete(orphan.oldId);
					this.clearOfflineRows(orphan.oldId);
					this.clients.set(clientId, orphan.cs);
					cs = orphan.cs;
					orphan.cs.updateClientId?.(clientId);
					this.wireClient(cs, clientId);
					cs.noteAdopted();
					const inter = this.stateStore.takeInterrupted(orphan.oldId);
					if (inter?.length) this.stateStore.saveInterrupted(clientId, inter);
				} else {
					if (this.quiesced) {
						throw new QuiesceRejectedError("新连接被拒绝，请等服务器恢复后重试");
					}
					let cwd = this.cwd;
					const saved = this.stateStore.get(clientId);
					const engineSaved = this.stateStore.getEngineSession?.(clientId, "pi");
					const candidateCwd = engineSaved?.cwd || saved.lastCwd;
					if (candidateCwd && candidateCwd !== this.cwd) {
						if (isRemoteWorkspaceUri(candidateCwd)) {
							cwd = candidateCwd;
						} else {
							try {
								const { stat } = await import("node:fs/promises");
								if ((await stat(candidateCwd)).isDirectory()) cwd = candidateCwd;
							} catch {}
						}
					}
					const preferredSessionFile = engineSaved?.sessionRef;
					let createOpts:
						| {
								blank?: boolean;
								blankTitle?: string;
								idleHeld?: boolean;
								preferredSessionFile?: string;
						  }
						| undefined;
					const requiresBlankSession = isOrphanAdoptionExcludedClientId(clientId);
					if (requiresBlankSession) {
						createOpts = { blank: true };
					} else {
						if (preferredSessionFile) {
							createOpts = { preferredSessionFile };
						}
						if (this.clients.size > 0) {
							try {
								const sessionBaseDir = resolveWorkspaceSessionDir(this.stateStore.dataDir, cwd);
								const recentPath =
									preferredSessionFile && existsSync(preferredSessionFile)
										? preferredSessionFile
										: await findMostRecentSessionFileFast(sessionBaseDir, cwd);
								const recent = recentPath ? resolve(recentPath) : undefined;
								const streamingOwner = recent ? findStreamingSessionOwnerImpl(this.clients, recent, clientId) : null;
								const owner = streamingOwner ?? (recent ? this.findSessionOwner(recent, clientId) : null);
								if (owner && (owner.connected || owner.isStreaming)) {
									createOpts = {
										blank: true,
										blankTitle: owner.title,
										...(owner.isStreaming ? {} : { idleHeld: true }),
									};
									if (streamingOwner) autoWatchStreaming = streamingOwner;
								}
							} catch {}
						}
					}
					let createFailed = false;
					const creating = ClientSession.create(clientId, cwd, this.stateStore, {
						...createOpts,
						onNotificationEvent: (event) => this.onNotificationEvent?.(event),
					})
						.catch((err) => {
							createFailed = true;
							throw err;
						})
						.finally(() => {
							this.pending.delete(clientId);
							// 与 pending.delete 同处 finally，避免 catch→finally 微任务窗口内新 detach 重写 pendingDetaches 残留泄漏
							if (createFailed && !this.clients.has(clientId)) this.pendingDetaches.delete(clientId);
						});
					this.pending.set(clientId, creating);
					cs = await creating;
					this.clients.set(clientId, cs);
					this.wireClient(cs, clientId);
					// 只有真的从历史恢复到别的目录才算「打开过这个项目」；启动默认目录不登记，
					// 否则从没打开过的目录会以 lastUsed:0 出现在左栏项目列表里。
					if (cwd !== this.cwd) this.stateStore.remember(clientId, cwd, { promote: false });
					if (cwd !== this.cwd) {
						send({
							type: "notice",
							level: "info",
							text: `已恢复上次的工作目录：${cwd}`,
							textEn: `Restored the last working directory: ${cwd}`,
						});
					}
				}
			}
		}
		const detachedSinks = this.pendingDetaches.get(clientId);
		if (detachedSinks?.has(send)) {
			detachedSinks.delete(send);
			if (detachedSinks.size === 0) this.pendingDetaches.delete(clientId);
			if (clientId.startsWith("device-task-") && !isBotExecutionRegistered(clientId) && cs.sinkCount() === 0) {
				this.clients.delete(clientId);
				this.roomHubStore?.onOwnerDisposed(clientId);
				this.roomHubStore?.removeViewer(clientId);
				await cs.dispose();
				this.onEngineClientDisposed?.(clientId);
				this.pokeExternalRunning(clientId);
				return cs;
			}
		} else {
			cs.attachSink(send);
			if (autoWatchStreaming) {
				// 对端正在流式输出：默认只读观战，可经 set_room_mode 解锁；
				// 多轮持续同屏：自动挂载后也不在流式结束瞬间踢回旧会话
				this.openSharedConversation(clientId, autoWatchStreaming.clientId, autoWatchStreaming.convId, sendShared, {
					readOnly: true,
					modeSource: "auto-live",
				});
			} else {
				this.resumeSharedConversation(clientId, sendShared);
			}
			if (!isSharedExecutionClientId(clientId)) send(this.globalInteractions());
			this.clearOfflineRows(clientId);
		}
		cs.onDisposed = () => this.releaseSharedClient(cs);
		cs.onQuit = this.onQuit;
		cs.onToolEvent = this.onToolEvent;
		cs.toolGuard = this.toolGuard;
		cs.onRunEvent = this.onRunEvent;
		cs.onConversationChanged = () => this.onConversationChanged?.();
		cs.onClientModelChanged = (snap) => this.onClientModelChanged?.(snap);
		cs.pluginToolsProvider = this.pluginToolsProvider;
		cs.pluginCommandsProvider = this.pluginCommandsProvider;
		cs.pluginBgTasksProvider = this.pluginBgTasksProvider;
		cs.pluginStopBgTask = this.pluginStopBgTask;
		cs.isQuiesced = () => this.quiesced;
		this.wireClient(cs, clientId);
		cs.onCwdChanged = (abs, roots) => this.onClientCwdChanged?.(abs, roots);
		this.onClientCwdChanged?.(cs.cwd, cs.workspaceRoots);
		void cs.resumeInterrupted(this.stateStore.listInterrupted(clientId, "pi"));
		return cs;
	}

	applyPluginAgentTools(): void {
		for (const cs of this.clients.values()) cs.refreshPluginTools();
	}

	mcpProjectCwds(): string[] {
		return [...new Set([...this.clients.values()].flatMap((cs) => cs.mcpProjectCwds()))];
	}

	refreshMcpProject(cwd: string): void {
		for (const cs of this.clients.values()) {
			if (resolve(cs.cwd) !== resolve(cwd)) continue;
			cs.broadcastMcpServers();
			cs.pushSettings();
		}
	}

	async setLocale(clientId: string, locale: string): Promise<void> {
		const cs = this.clients.get(clientId);
		if (cs) {
			await cs.setLocale(locale);
			return;
		}
		const inflight = this.pending.get(clientId);
		if (inflight) {
			try {
				await (await inflight).setLocale(locale);
			} catch {}
		}
	}

	applyPluginCommandCatalog(): void {
		for (const cs of this.clients.values()) void cs.pushSlashCommands();
	}

	applyPluginMarkers(): void {
		for (const cs of this.clients.values()) cs.refreshPluginMarkers();
	}

	refreshBackgroundServers(): void {
		for (const cs of this.clients.values()) cs.refreshBgTasks();
	}

	detach(clientId: string, send: (msg: ServerMessage) => void): void {
		const binding = this.sharedViewers.get(clientId);
		const bindingSend = binding?.send as
			(((msg: ServerMessage) => void) & { __piOriginalSend?: (msg: ServerMessage) => void }) | undefined;
		if (binding && (binding.send === send || bindingSend?.__piOriginalSend === send)) {
			binding.close();
			binding.close = () => {};
		}
		const cs = this.clients.get(clientId);
		if (cs) {
			cs.detachSink(send);
			if (cs.sinkCount() === 0) {
				// 全部 sink 移除后同步解除 Room 附着，避免幽灵 subscriber 导致空闲 Room 无法回收
				this.roomHubStore?.detachViewer(clientId);
				if (
					clientId.startsWith("canvas:") ||
					clientId.startsWith("canvas-") ||
					(clientId.startsWith("device-task-") && !isBotExecutionRegistered(clientId))
				) {
					this.clients.delete(clientId);
					this.roomHubStore?.onOwnerDisposed(clientId);
					this.roomHubStore?.removeViewer(clientId);
					void cs.dispose().catch(() => {});
					this.onEngineClientDisposed?.(clientId);
					this.pokeExternalRunning(clientId);
					return;
				}
				if (!AgentService.isPseudoClientId(clientId)) {
					this.offlineSince.set(clientId, Date.now());
					this.pokeExternalRunning(clientId);
					this.armOfflineRowExpiry(clientId, cs);
					this.armOfflineSessionEviction(clientId, cs);
				}
			}
		} else if (this.pending.has(clientId)) {
			let set = this.pendingDetaches.get(clientId);
			if (!set) {
				set = new Set();
				this.pendingDetaches.set(clientId, set);
			}
			set.add(send);
		}
	}

	get(clientId: string): ClientSession | undefined {
		return this.clients.get(clientId);
	}

	pluginClient(): ClientSession | undefined {
		let fallback: ClientSession | undefined;
		for (const cs of this.clients.values()) {
			if (!fallback) fallback = cs;
			try {
				if (cs.activeConversations() > 0) return cs;
			} catch {}
		}
		return fallback;
	}

	recordInterruptedRuns(): void {
		recordPiInterruptedRuns(this.clients, this.stateStore);
	}

	async resumeInterruptedInBackground(clientId: string): Promise<void> {
		if (this.quiesced) return;
		const noop = () => {};
		const cs = await this.attach(clientId, noop);
		cs.detachSink(noop);
	}

	getCapabilities(): AgentEngineCapabilities {
		return DEFAULT_PI_CAPABILITIES;
	}

	async disposeAll(): Promise<void> {
		this.recordInterruptedRuns();
		for (const timer of this.offlineTimers.values()) clearTimeout(timer);
		this.offlineTimers.clear();
		for (const timer of this.offlineEvictTimers.values()) clearTimeout(timer);
		this.offlineEvictTimers.clear();
		this.offlineSince.clear();
		this.roomHubStore?.dispose();
		this.roomHubStore = undefined;
		const all = [...this.clients.values()];
		this.clients.clear();
		await Promise.all(all.map((cs) => cs.dispose()));
	}
}

/**
 * 注入 pi 会话共享的 MCP 项目运行时（由 `engine-runtime` 在懒加载 pi 引擎时调用）。
 * 走本模块导出，避免 `engine-runtime` 直接耦合 `agent-service.ts` 的静态字段。
 */
export function setPiMcpProjects(mcpProjects: typeof ClientSession.mcpProjects): void {
	ClientSession.mcpProjects = mcpProjects;
}
