/**
 * 共享会话（跨客户端观战 / 共享读写）注册与路由（从 agent-service-daemon 抽出，零反向依赖）。
 *
 * 本模块只接收调用方注入的客户端登记簿、共享绑定表与全局交互收集器，
 * 不反向 import agent-service-daemon / agent-service / index；会话对象以最小结构接口描述。
 * 行为、报错文案与边界条件与原 daemon 内实现保持完全一致。
 */
import { isDeviceTaskClientId, isPseudoClientId } from "./client-id-utils.js";
import type { Conversation } from "./contracts/agent-contracts.js";
import type { RoomAttachModeSource } from "./conversation-registry.js";
import {
	findStreamingSessionOwner as findStreamingSessionOwnerImpl,
	type SessionOwnerInfo,
} from "./external-running-index.js";
import type { QuestionAnswer, RoomAttachMode, ServerMessage } from "./protocol.js";
import { createLogger } from "./logger.js";

const sharedLog = createLogger("shared-conversation");

/** 宿主若自带 RoomHub，则生命周期日志已由 RoomHubCore 统一输出，此处不重复记录。 */
function hostHasRoomHub(host: unknown): boolean {
	return Boolean(host && typeof host === "object" && "roomHub" in host);
}

/** 共享会话用到的持有方最小结构（ClientSession 结构兼容）。 */
export interface SharedClient {
	getConversation(id: string): Conversation | undefined;
	conversationStreaming(conv: Conversation): boolean;
	sinkCount(): number;
	switchSession(sessionFile: string): Promise<unknown>;
	flushSnapshot(forceFull?: boolean): void;
	subscribeConversation(conv: Conversation, send: (message: ServerMessage) => void): () => void;
	detachSink(send: (msg: ServerMessage) => void): void;
	sharedPendingMessages(): ServerMessage[];
	resolveQuestion(id: string, answers: QuestionAnswer[], cancelled?: boolean, cancelReason?: string): boolean;
	resolveToolApproval(
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		scope?: "once" | "category" | "all",
	): boolean;
	emitSharedInteraction(msg: ServerMessage): void;
}

/** 共享观战绑定：owner 上的某条会话以 viewer 身份接收快照与交互事件。 */
export interface SharedViewerBinding<C extends SharedClient = SharedClient> {
	owner: C;
	conversation: Conversation;
	ownerClientId: string;
	conversationId: string;
	readOnly: boolean;
	/** 当前 readOnly 的来源：auto-live 在对端回合结束后自动降级回可写。 */
	modeSource?: RoomAttachModeSource;
	sessionFile?: string;
	close: () => void;
	send: (message: ServerMessage) => void;
}

/** 共享会话模块的宿主上下文（由 AgentService 提供，状态仍归 daemon 持有）。 */
export interface SharedConversationHost<C extends SharedClient = SharedClient> {
	readonly clients: ReadonlyMap<string, C>;
	readonly sharedViewers: Map<string, SharedViewerBinding<C>>;
	readonly sharedInteractionSinks: WeakMap<C, (msg: ServerMessage) => void>;
	globalInteractions(excludeOwner?: C): Extract<ServerMessage, { type: "global_interactions" }>;
	openSharedConversation(
		viewerClientId: string,
		ownerClientId: string,
		convId: string,
		send: (message: ServerMessage) => void,
		options?: { readOnly?: boolean; modeSource?: RoomAttachModeSource },
	): boolean;
	closeSharedConversation(viewerClientId: string): void;
	subscribeSharedConversation(viewerClientId: string, binding: SharedViewerBinding<C>): void;
	sharedConversationTarget(viewerClientId: string): SharedViewerBinding<C> | undefined;
	/** 当 auto-live 临时只读的对端回合结束后，同步把 Room viewer 放回默认权限并返回最终模式。 */
	onAutoReadOnlyReleased?(viewerClientId: string, roomId: string): RoomAttachMode | void;
}

const isSharedExecutionClientId = (id: string): boolean => isPseudoClientId(id) || isDeviceTaskClientId(id);

export function openSharedConversation<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerClientId: string,
	ownerClientId: string,
	convId: string,
	send: (message: ServerMessage) => void,
	options: { readOnly?: boolean; modeSource?: RoomAttachModeSource } = {},
): boolean {
	const viewer = host.clients.get(viewerClientId);
	const owner = host.clients.get(ownerClientId);
	const conversation = owner?.getConversation(convId);
	if (!viewer || !owner || !conversation) return false;
	const prevBinding = host.sharedViewers.get(viewerClientId);
	host.closeSharedConversation(viewerClientId);
	const mode: RoomAttachMode = options.readOnly === true ? "ro" : "rw";
	const modeSource: RoomAttachModeSource = options.modeSource ?? (options.readOnly === true ? "manual" : "default");
	const binding: SharedViewerBinding<C> = {
		owner,
		conversation,
		ownerClientId,
		conversationId: convId,
		readOnly: options.readOnly === true,
		modeSource,
		sessionFile: conversation.session?.sessionFile,
		close: () => {},
		send,
	};
	host.sharedViewers.set(viewerClientId, binding);
	host.subscribeSharedConversation(viewerClientId, binding);
	if (!hostHasRoomHub(host)) {
		sharedLog.info("room_shared_open", {
			viewerClientId,
			ownerClientId,
			convId,
			mode,
			modeSource,
		});
	}
	if (prevBinding && prevBinding.conversationId === convId) {
		const from: RoomAttachMode = prevBinding.readOnly ? "ro" : "rw";
		if (from !== mode || prevBinding.modeSource !== modeSource) {
			sharedLog.info("room_mode_switched", {
				viewerClientId,
				convId,
				from,
				to: mode,
				source: modeSource,
			});
		}
	}
	return true;
}

/** 若另一客户端正在流式输出目标会话，自动以共享/只读模式挂载并在对方回合结束后释放 */
export function tryAttachStreamingSession<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerClientId: string,
	sessionFile: string,
	send: (m: ServerMessage) => void,
	sessionId?: string,
): boolean {
	const rawFile = (sessionFile ?? "").trim();
	const rawSid = sessionId?.trim() ?? "";
	const target = rawFile || rawSid;
	if (!target) return false;

	let owner: SessionOwnerInfo | null = null;
	let lookupFile = rawFile;
	let lookupSid = rawSid;

	// 处理无 sessionId 的跨端流式临时标识：peer:<ownerClientId>:<convId> / peerfile:<absPath>
	if (!lookupFile && lookupSid.startsWith("peer:")) {
		const rest = lookupSid.slice("peer:".length);
		const sep = rest.lastIndexOf(":");
		if (sep > 0) {
			const ownerClientId = rest.slice(0, sep);
			const ownerConvId = rest.slice(sep + 1);
			if (ownerClientId && ownerClientId !== viewerClientId && ownerConvId) {
				const ownerCs = host.clients.get(ownerClientId);
				const conv = ownerCs?.getConversation(ownerConvId);
				if (ownerCs && conv && ownerCs.conversationStreaming(conv)) {
					owner = {
						clientId: ownerClientId,
						convId: conv.id,
						title: conv.title,
						cwd: conv.cwd,
						isStreaming: true,
						connected: ownerCs.sinkCount() > 0,
					};
				}
			}
		}
	} else if (!lookupFile && lookupSid.startsWith("peerfile:")) {
		lookupFile = lookupSid.slice("peerfile:".length);
		lookupSid = "";
	} else if (!lookupFile && lookupSid) {
		// 若传的是 viewer 本地对话 id（switch_conversation）：本端已在流式则不抢占；本端空闲则按其 sessionFile/sessionId 查对端流式宿主
		const viewer = host.clients.get(viewerClientId);
		const localConv = viewer?.getConversation(lookupSid);
		if (viewer && localConv) {
			if (viewer.conversationStreaming(localConv)) return false;
			try {
				lookupFile = localConv.session?.sessionFile ?? "";
				lookupSid = localConv.session?.sessionId ?? lookupSid;
			} catch {}
		}
	}

	if (!owner) {
		owner = findStreamingSessionOwnerImpl(
			host.clients as unknown as Parameters<typeof findStreamingSessionOwnerImpl>[0],
			lookupFile,
			viewerClientId,
			lookupSid,
		);
	}
	if (!owner) return false;
	// 对端正在流式输出：默认只读观战（auto-live），用户可经 set_room_mode 切为 manual；
	// 多轮持续同屏：流式结束后不踢回旧会话，但 auto-live 临时只读会在双源确认结束后自动解锁为可写。
	const readOnly = true;
	const ok = host.openSharedConversation(viewerClientId, owner.clientId, owner.convId, send, {
		readOnly,
		modeSource: "auto-live",
	});
	if (ok) {
		send({
			type: "transition_progress",
			kind: "session",
			target,
			phase: "done",
			progress: 100,
			text: readOnly ? "已进入只读观战模式" : "已进入实时共享模式",
			textEn: readOnly ? "Attached in read-only live view" : "Attached in live shared view",
		});
	}
	return ok;
}

/** 宿主已销毁：解除观战绑定并让观战端按磁盘最新内容切回自己的可写会话（不再因流式结束自动踢人）。 */
function releaseViewerOfDestroyedOwner<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerClientId: string,
	binding: SharedViewerBinding<C>,
): void {
	let sessionFile = binding.sessionFile;
	try {
		sessionFile = binding.conversation.session?.sessionFile || sessionFile;
	} catch {}
	host.closeSharedConversation(viewerClientId);
	const viewer = host.clients.get(viewerClientId);
	if (!viewer) return;
	if (sessionFile && typeof viewer.switchSession === "function") {
		void viewer.switchSession(sessionFile).catch(() => {
			viewer.flushSnapshot?.(true);
		});
	} else {
		viewer.flushSnapshot?.(true);
	}
}

export function subscribeSharedConversation<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerClientId: string,
	binding: SharedViewerBinding<C>,
): void {
	const { owner, conversation, ownerClientId, conversationId: convId, send } = binding;
	const close = owner.subscribeConversation(conversation, (message) => {
		if (host.sharedConversationTarget(viewerClientId) !== binding) return;
		if (message.type === "snapshot" || message.type === "snapshot_delta") {
			// auto-live 临时只读：仅当持有方运行态与本帧快照双源都确认不再流式时，才原位释放回 Room 默认权限；
			// manual（用户手动锁只读）与 default（delegate/scheduler）不受影响。
			if (binding.readOnly && binding.modeSource === "auto-live") {
				const frameStreaming = (message.state as { isStreaming?: boolean } | undefined)?.isStreaming === true;
				if (!owner.conversationStreaming(conversation) && !frameStreaming) {
					const from: RoomAttachMode = binding.readOnly ? "ro" : "rw";
					const nextMode = host.onAutoReadOnlyReleased?.(viewerClientId, convId) ?? "rw";
					binding.readOnly = nextMode === "ro";
					binding.modeSource = "default";
					// 宿主有 onAutoReadOnlyReleased 时由 RoomHubCore 记录切换，避免重复
					if (!host.onAutoReadOnlyReleased && from !== nextMode) {
						sharedLog.info("room_mode_switched", {
							viewerClientId,
							convId,
							from,
							to: nextMode,
							source: "default",
						});
					}
				}
			}
			const sharedConversation = {
				owner: ownerClientId,
				conversationId: convId,
				...(binding.readOnly ? { readOnly: true } : {}),
			};
			send({
				...message,
				state: {
					...message.state,
					clientId: viewerClientId,
					sharedConversation,
				},
			} as ServerMessage);
		} else send(message);
	});
	binding.close = close;
	// 同步首帧 snapshot 可能已触发自动释放并解绑：此时立刻退订，避免遗留订阅泄漏。
	if (host.sharedConversationTarget(viewerClientId) !== binding) close();
}

export function resumeSharedConversation<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerClientId: string,
	send: (message: ServerMessage) => void,
): void {
	const binding = host.sharedConversationTarget(viewerClientId);
	if (!binding) return;
	binding.close();
	binding.send = send;
	host.subscribeSharedConversation(viewerClientId, binding);
}

export function releaseSharedClient<C extends SharedClient>(host: SharedConversationHost<C>, client: C): void {
	for (const [viewerId, binding] of host.sharedViewers) {
		if (binding.owner === client) {
			if (host.clients.get(viewerId) === client) {
				host.closeSharedConversation(viewerId);
			} else {
				// 宿主已销毁：观战端切回正常可写会话（按磁盘最新内容重载），而不是停留在旧绑定上。
				releaseViewerOfDestroyedOwner(host, viewerId, binding);
			}
		} else if (host.clients.get(viewerId) === client) {
			host.closeSharedConversation(viewerId);
		}
	}
	const relay = host.sharedInteractionSinks.get(client);
	if (relay) {
		client.detachSink(relay);
		host.sharedInteractionSinks.delete(client);
		const interactions = host.globalInteractions(client);
		for (const [id, viewer] of host.clients) {
			if (viewer !== client && !isSharedExecutionClientId(id)) viewer.emitSharedInteraction(interactions);
		}
	}
}

export function closeSharedConversation<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerClientId: string,
	reason = "close",
): void {
	const binding = host.sharedViewers.get(viewerClientId);
	host.sharedViewers.delete(viewerClientId);
	binding?.close();
	if (binding && !hostHasRoomHub(host)) {
		sharedLog.info("room_shared_released", {
			viewerClientId,
			ownerClientId: binding.ownerClientId,
			convId: binding.conversationId,
			reason,
		});
	}
}

export function sharedConversationTarget<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerClientId: string,
): SharedViewerBinding<C> | undefined {
	const binding = host.sharedViewers.get(viewerClientId);
	if (
		binding &&
		host.clients.get(binding.ownerClientId) === binding.owner &&
		binding.owner.getConversation(binding.conversationId) === binding.conversation
	)
		return binding;
	if (binding) host.closeSharedConversation(viewerClientId);
	return undefined;
}

export function resolveSharedQuestion<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerId: string,
	id: string,
	answers: QuestionAnswer[],
	cancelled?: boolean,
	cancelReason?: string,
): boolean {
	if (!host.clients.has(viewerId) || isSharedExecutionClientId(viewerId)) return false;
	const shared = host.sharedConversationTarget(viewerId);
	if (
		shared?.owner
			.sharedPendingMessages()
			.some(
				(pending) =>
					pending.type === "question_pending" && pending.id === id && pending.conversationId === shared.conversationId,
			)
	) {
		return shared.owner.resolveQuestion(id, answers, cancelled, cancelReason);
	}
	for (const [ownerId, owner] of host.clients) {
		if (isSharedExecutionClientId(ownerId) && owner.resolveQuestion(id, answers, cancelled, cancelReason)) return true;
	}
	return false;
}

export type ToolApprovalArgs = [
	id: string,
	decision: "approve" | "deny" | "edit",
	editedParams?: unknown,
	reason?: string,
	scope?: "once" | "category" | "all",
];

export function resolveSharedToolApproval<C extends SharedClient>(
	host: SharedConversationHost<C>,
	viewerId: string,
	args: ToolApprovalArgs,
): boolean {
	if (!host.clients.has(viewerId) || isSharedExecutionClientId(viewerId)) return false;
	const shared = host.sharedConversationTarget(viewerId);
	if (
		shared?.owner
			.sharedPendingMessages()
			.some(
				(pending) =>
					pending.type === "tool_approval_pending" &&
					pending.id === args[0] &&
					pending.conversationId === shared.conversationId,
			)
	) {
		shared.owner.resolveToolApproval(...args);
		return true;
	}
	for (const [ownerId, owner] of host.clients) {
		if (!isSharedExecutionClientId(ownerId)) continue;
		if (!owner.sharedPendingMessages().some((msg) => msg.type === "tool_approval_pending" && msg.id === args[0]))
			continue;
		owner.resolveToolApproval(...args);
		return true;
	}
	return false;
}
