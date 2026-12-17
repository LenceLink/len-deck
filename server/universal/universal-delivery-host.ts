/**
 * Universal 引擎（AGY / Claude / Codex / CodeBuddy）统一运行态门禁宿主。
 *
 * 把「退役会话保护 / 唯一喂轮出口 / 统一入站投递门 / 压缩门」收在本模块，
 * universal-session.ts 只做接线，避免继续膨胀（行数基线 <= 8280）。
 *
 * 单源复用：
 * - 退役判定与喂轮闸门：`server/session-turns.ts`（`guardDisposable` / `isRetiredTarget` / `assertTargetTurnable`）
 * - 门相位与意图队列：`server/conversation-delivery.ts`（`deliveryMode` / `ConversationDelivery` / `CompactionGate`）
 *
 * 保留既有活轮（streaming / starting）下的 followUpQueues / steeringQueue / agySteerDelaySec 缓冲窗，
 * 仅在 gated 窗口把入站消息停泊到 `conv.delivery` 并回发 `prompt_queued`，闭集排空点自动重投。
 */
import type { PromptAttachment, ServerMessage } from "../protocol.js";
import {
	ConversationDelivery,
	deliveryMode,
	runningCompaction,
	type DeliveryHost,
	type DeliveryIntent,
	type DeliveryMode,
	type DeliveryResult,
} from "../conversation-delivery.js";
import { assertTargetTurnable, guardDisposable, isRetiredTarget, SessionRetiredError } from "../session-turns.js";
import type { AgentEventSink, BaseAgentDriver } from "./driver-base.js";
import type { UniversalConversation } from "./universal-types.js";

/** 一次投递的受理票据：被后续门禁挡回时置 false，宿主据此把意图留在队列里。 */
export interface DeliveryTicket {
	accepted: boolean;
}

interface PromptCallOpts {
	background?: boolean;
	cwd?: string;
	clientTurnId?: string;
	requeueEntry?: unknown;
	deliveryTicket?: DeliveryTicket;
}

type PromptWithTicket = (
	text: string,
	attachments?: PromptAttachment[],
	queue?: boolean,
	targetConv?: UniversalConversation,
	rebuiltContext?: string,
	opts?: PromptCallOpts,
) => Promise<void>;

/** UniversalSession 在运行时暴露给门禁宿主的字段/方法（私有字段仅在本模块内部通过该视图只读）。 */
interface UniversalDeliverySession {
	readonly disposed: boolean;
	readonly switchingProject: boolean;
	readonly abortPromise: unknown;
	readonly driver: BaseAgentDriver;
	readonly activeConvId: string;
	readonly cwd: string;
	readonly driverFactory?: unknown;
	readonly conversations: Map<string, UniversalConversation>;
	isConvStreamingLocal(convId: string): boolean;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	flushSnapshot(forceFull?: boolean): void;
	send(msg: ServerMessage): void;
	prompt: PromptWithTicket;
}

function asSession(host: unknown): UniversalDeliverySession {
	return host as UniversalDeliverySession;
}

/** 喂轮前退役护盾：任何直接构造的 driver 都必须先经过这里（幂等）。 */
export function guardDriver<T extends BaseAgentDriver>(driver: T): T {
	return guardDisposable(driver);
}

/** 唯一喂轮出口（prompt）：退役 driver fail-closed 抛 `SessionRetiredError`；同步锁 starting 窗口。 */
export function sendTurnPrompt(
	driver: BaseAgentDriver,
	text: string,
	attachments: PromptAttachment[] | undefined,
	sink: AgentEventSink,
	startingConv?: UniversalConversation,
): Promise<void> {
	try {
		assertTargetTurnable(driver, "prompt");
	} catch (err) {
		return Promise.reject(err);
	}
	if (!startingConv) return driver.sendPrompt(text, attachments, sink);
	startingConv.promptInFlight = true;
	const clearStarting = (): void => {
		if (startingConv.promptInFlight) startingConv.promptInFlight = false;
	};
	// 首事件到达即结束 starting 窗口；函数回调原样转发并返回值，保证异步 sink 不悬空。
	const touchedSink = new Proxy(sink, {
		get: (target, key: keyof AgentEventSink) => {
			const value = target[key];
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				clearStarting();
				return (value as (...a: unknown[]) => unknown).apply(target, args);
			};
		},
	});
	return driver.sendPrompt(text, attachments, touchedSink).finally(clearStarting);
}

/** 唯一插队出口（steer）：退役 driver fail-closed 抛 `SessionRetiredError`。 */
export function steerTurnDriver(
	driver: BaseAgentDriver,
	sessionId: string,
	text: string,
	attachments?: PromptAttachment[],
): Promise<{ ok: boolean; reason?: string }> {
	try {
		assertTargetTurnable(driver, "steer");
	} catch (err) {
		return Promise.reject(err);
	}
	if (typeof driver.steerTurn !== "function") return Promise.resolve({ ok: false, reason: "steer unsupported" });
	return driver.steerTurn(sessionId, text, attachments);
}

/** 停泊意图附带的重投上下文（后台轮次 / 编辑重发等内部入站消息不丢原始语义）。 */
interface ParkedPromptPayload {
	attachments?: PromptAttachment[];
	background?: boolean;
	cwd?: string;
	rebuiltContext?: string;
	clientTurnId?: string;
}

function payloadOf(intent: DeliveryIntent): ParkedPromptPayload {
	const raw = intent.items?.[0];
	if (Array.isArray(raw)) return { attachments: raw as PromptAttachment[] };
	return raw && typeof raw === "object" ? (raw as ParkedPromptPayload) : {};
}

/**
 * 每个 UniversalSession 一个投递门宿主：
 * - `modeOf(conv)` 是唯一「现在能不能投递」判定（closed > retired/blocked/compacting > live/idle）；
 * - `parkPrompt` 在门关时入队并回发 `prompt_queued`；
 * - `drain` 在门开排空点按 FIFO 重投；
 * - `closeAll` / `closeConversation` 在 dispose / 会话关闭时触发 onDropped。
 */
export class UniversalDeliveryGate {
	private readonly owner: UniversalDeliverySession;
	private readonly tracked = new Set<UniversalConversation>();

	constructor(host: unknown) {
		this.owner = asSession(host);
	}

	/** 单源判定：映射到 conversation-delivery 的 deliveryMode()。 */
	modeOf(conv: UniversalConversation): DeliveryMode {
		const driver = (conv as { driver?: BaseAgentDriver }).driver ?? this.owner.driver;
		const retired = Boolean(driver) && isRetiredTarget(driver);
		return deliveryMode({
			closed: this.owner.disposed === true || conv.deliveryClosed === true,
			retired,
			blocked: this.owner.switchingProject === true || this.owner.abortPromise !== null,
			compacting: conv.compaction != null,
			streaming: this.owner.isConvStreamingLocal(conv.id),
			starting: conv.promptInFlight === true,
		});
	}

	private queueOf(conv: UniversalConversation): ConversationDelivery {
		this.tracked.add(conv);
		return (conv.delivery ??= new ConversationDelivery());
	}

	/** 门关窗口的入站处理：停泊入队并回发 `prompt_queued`；closed 时走 onDropped。 */
	handleGatedPrompt(
		conv: UniversalConversation,
		text: string,
		attachments: PromptAttachment[] | undefined,
		mode: DeliveryMode,
		cwd: string,
		rebuiltContext: string,
		opts?: PromptCallOpts,
	): void {
		const ticket = opts?.deliveryTicket;
		if (ticket) {
			if (mode === "gated") ticket.accepted = false;
			return;
		}
		const background = Boolean(opts?.background && this.owner.driverFactory);
		const payload: ParkedPromptPayload = {
			...(attachments && attachments.length > 0 ? { attachments } : {}),
			...(background ? { background: true, cwd } : {}),
			...(rebuiltContext ? { rebuiltContext } : {}),
			...(opts?.clientTurnId ? { clientTurnId: opts.clientTurnId } : {}),
		};
		if (mode === "gated") {
			this.parkPrompt(conv, text, attachments, payload);
			return;
		}
		this.dropPrompt(conv, text, attachments, "closed");
	}

	/** 停泊一条用户/内部入站消息；回执与客户端乐观排队气泡契约对齐。 */
	parkPrompt(
		conv: UniversalConversation,
		text: string,
		attachments?: PromptAttachment[],
		payload?: ParkedPromptPayload,
	): "queued" | "rejected" {
		const rawText = (text ?? "").trim();
		const queue = this.queueOf(conv);
		const tag = `user-prompt:${rawText}`;
		const alreadyQueued = queue.hasTag(tag);
		const hasPayload =
			payload &&
			(payload.attachments?.length ||
				payload.background ||
				payload.cwd ||
				payload.rebuiltContext ||
				payload.clientTurnId);
		const intent: DeliveryIntent = {
			tag,
			kind: "user-prompt",
			text: rawText,
			...(hasPayload ? { items: [payload] } : {}),
			createdAt: Date.now(),
		};
		if (!queue.park(intent)) {
			this.owner.emitNotice(
				"warning",
				"对话待发消息积压过多，这条消息没有排队；等当前操作结束后再发一次。",
				"Too many queued messages for this conversation, so this one was not queued; send it again once the current operation finishes.",
			);
			return "rejected";
		}
		this.owner.send({ type: "prompt_queued", conversationId: conv.id, text: rawText });
		this.owner.emitNotice(
			"info",
			alreadyQueued
				? "当前对话暂不可投递：这条消息已经在排队里，稍后恢复后只会发送一次。"
				: "当前对话暂不可投递：消息已排队，稍后恢复后会自动发送。",
			alreadyQueued
				? "Delivery is temporarily gated: this message is already queued and will be sent once when delivery resumes."
				: "Delivery is temporarily gated: your message is queued and will be sent automatically once delivery resumes.",
		);
		this.owner.flushSnapshot(true);
		return "queued";
	}

	/** 门处于 closed 时直接告知调用方消息作废（不留悬空意图）。 */
	private dropPrompt(
		conv: UniversalConversation,
		text: string,
		attachments: PromptAttachment[] | undefined,
		reason: "closed" | "failed",
		error?: unknown,
	): void {
		const rawText = (text ?? "").trim();
		this.dropIntent(
			conv,
			{
				tag: `user-prompt:${rawText}`,
				kind: "user-prompt",
				text: rawText,
				...(attachments && attachments.length > 0 ? { items: [attachments] } : {}),
				createdAt: Date.now(),
			},
			reason,
			error,
		);
	}

	private dropIntent(
		_conv: UniversalConversation,
		intent: DeliveryIntent,
		reason: "closed" | "failed" | "superseded",
		error?: unknown,
	): void {
		if (reason === "superseded") return;
		const label = (intent.text ?? "").trim().slice(0, 80);
		const detail = error instanceof Error ? error.message : error ? String(error) : "";
		if (reason === "closed") {
			this.owner.emitNotice(
				"warning",
				`对话已关闭，消息未能发送${label ? `：${label}` : ""}`,
				`The conversation is closed, so the message was not sent${label ? `: ${label}` : ""}`,
			);
		} else {
			this.owner.emitNotice(
				"warning",
				`消息投递失败${label ? `：${label}` : ""}${detail ? `（${detail}）` : ""}`,
				`Failed to deliver message${label ? `: ${label}` : ""}${detail ? ` (${detail})` : ""}`,
			);
		}
		this.owner.flushSnapshot(true);
	}

	private hostFor(conv: UniversalConversation): DeliveryHost {
		return {
			mode: () => this.modeOf(conv),
			deliver: async (intent): Promise<DeliveryResult> => {
				const mode = this.modeOf(conv);
				if (mode === "closed") throw new Error("对话已关闭，投递目标不存在");
				if (mode === "gated") return "gated";
				const ticket: DeliveryTicket = { accepted: true };
				const payload = payloadOf(intent);
				// 原后台消息保持后台语义；其余非活动会话轮次结束后仍可用后台模式重投，避免被 activeConv 校验挡回。
				const background =
					payload.background === true || (conv.id !== this.owner.activeConvId && Boolean(this.owner.driverFactory));
				try {
					await this.owner.prompt(
						intent.text ?? "",
						payload.attachments,
						undefined,
						conv,
						payload.rebuiltContext ?? "",
						{
							...(background ? { background: true, cwd: payload.cwd ?? conv.cwd ?? this.owner.cwd } : {}),
							...(payload.clientTurnId ? { clientTurnId: payload.clientTurnId } : {}),
							deliveryTicket: ticket,
						},
					);
				} catch (err) {
					if (err instanceof SessionRetiredError) return "gated";
					throw err;
				}
				return ticket.accepted ? "delivered" : "gated";
			},
			onDelivered: (intent) => {
				if (intent.kind === "user-prompt") this.owner.flushSnapshot();
			},
			onDropped: (intent, reason, error) => this.dropIntent(conv, intent, reason, error),
			onRetryable: (intent, error) => {
				console.warn(`[universal-delivery] ${intent.kind} 提交点副作用失败`, error);
			},
		};
	}

	/** 门开排空点：把停泊意图 FIFO 重投；门仍关时保留。 */
	async drain(conv: UniversalConversation): Promise<void> {
		const queue = conv.delivery;
		if (!queue || queue.size === 0) {
			if (queue) this.tracked.delete(conv);
			return;
		}
		if (this.owner.disposed === true || conv.deliveryClosed === true) {
			queue.close(this.hostFor(conv));
			this.tracked.delete(conv);
			return;
		}
		await queue.drain(this.hostFor(conv));
		if (queue.size === 0) this.tracked.delete(conv);
	}

	/** 跨项目切换收尾：旧项目卸载会话上未投出的停泊消息迁移到新活动会话，再排空活动会话。 */
	drainAfterProjectSwitch(activeConv: UniversalConversation): void {
		if (this.owner.disposed === true) return;
		const liveIds = new Set<string>([activeConv.id]);
		for (const conv of this.owner.conversations.values()) liveIds.add(conv.id);
		for (const conv of [...this.tracked]) {
			if (conv === activeConv || liveIds.has(conv.id)) continue;
			const queue = conv.delivery;
			if (queue && queue.size > 0) {
				const target = this.queueOf(activeConv);
				for (const intent of [...queue.pending]) {
					if (intent.kind === "user-prompt") target.park({ ...intent });
				}
			}
			queue?.removeKind("user-prompt");
			queue?.close(this.hostFor(conv));
			this.tracked.delete(conv);
		}
		void this.drain(activeConv).catch(() => {});
	}

	/** 单会话关闭：尚未投出的意图全部走 onDropped。 */
	closeConversation(conv: UniversalConversation): void {
		conv.deliveryClosed = true;
		const queue = conv.delivery;
		if (queue) queue.close(this.hostFor(conv));
		this.tracked.delete(conv);
	}

	/** 宿主 dispose：全部停泊意图走 onDropped（closed）。 */
	closeAll(): void {
		for (const conv of [...this.tracked]) this.closeConversation(conv);
		this.tracked.clear();
	}

	/** 压缩开始：写入 CompactionGate（deliveryModeOf 立即返回 gated）。 */
	beginCompaction(conv: UniversalConversation, reason = "manual"): void {
		conv.compaction = runningCompaction(reason, Date.now());
	}

	/** 压缩结束（成功/失败/取消统一在 finally 调用）：释放门并立即排空停泊消息。 */
	endCompaction(conv: UniversalConversation): void {
		conv.compaction = null;
		void this.drain(conv).catch(() => {});
	}

	/** 回合收尾：清 starting 窗口并排空停泊意图。 */
	onTurnFinalized(conv: UniversalConversation): void {
		conv.promptInFlight = false;
		void this.drain(conv).catch(() => {});
	}
}

/** 工厂：在 UniversalSession 字段初始化阶段创建门禁宿主（闭包惰性读取会话字段）。 */
export function createDeliveryGate(session: unknown): UniversalDeliveryGate {
	return new UniversalDeliveryGate(session);
}
