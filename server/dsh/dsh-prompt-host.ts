/**
 * DSH 用户提示词投递（门禁拦截 / 排队 / 乐观消息 / 票据）单源切片。
 *
 * 从 dsh-agent-service.ts 抽出以保持主文件行数基线，并统一门关与失败路径：
 * - 带 deliveryTicket 时只回报 accepted=false 返回，不重复 park（避免同 tag 被幂等吞掉）；
 * - 不带票据时门关一律 park + prompt_queued，失败回报 prompt_rejected，绝不静默丢消息。
 */
import { discoverDiskSkills } from "../skill-discovery.js";
import { startTurnTiming, finishTurnTiming } from "../turn-timing.js";
import { scanAtMentions, formatPromptWithSkills } from "../domains/attachments.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import type { SandboxManager } from "../sandbox-service.js";
import { SessionRetiredError } from "../session-turns.js";
import type { DeliveryMode } from "../conversation-delivery.js";
import type { PromptAttachment, ServerMessage, UiMessage, UiSkillInfo } from "../protocol.js";
import type { DshRuntime } from "./dsh-client.js";
import type { DshConversation } from "./dsh-conversation.js";
import { createDshOptimisticUserMessage, removeDshOptimisticMessage } from "./dsh-content-host.js";
import type { DshDeliveryTicket } from "./dsh-delivery-host.js";

/** 提示词投递宿主面（由 DshClientSession 传入 this，字段为实时读取）。 */
export interface DshPromptHost {
	readonly cwd: string;
	readonly agentDir: string;
	runtime: DshRuntime;
	runtimeGen: number;
	workspaceGeneration: number;
	switchingWorkspace: boolean;
	pendingQuestion: { conversationId?: string } | null;
	runtimeReady: boolean;
	runtimeRestarting: boolean;
	disposed: boolean;
	skillsCache: UiSkillInfo[];
	sandboxes: SandboxManager;
	quiesceBlocked(): boolean;
	deliveryModeOf(conv: DshConversation): DeliveryMode;
	parkPrompt(
		conv: DshConversation,
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		sysPrefix?: string,
		clientTurnId?: string,
		existingOptimisticId?: string,
	): boolean;
	ensurePermissionDefault(conv: DshConversation): Promise<void>;
	buildContentBlocks(text: string, attachments?: PromptAttachment[]): Promise<Record<string, unknown>[]>;
	flushSnapshot(forceFull?: boolean): void;
	emitConversations(): void;
	emit(msg: ServerMessage): void;
	sendRuntimePrompt(runtime: DshRuntime, sessionId: string, contentBlocks: unknown[]): Promise<void>;
	drainDelivery(conv: DshConversation | undefined | null): Promise<void>;
	startDshTurnDiff(conv: DshConversation, userMessageId: string, userText: string): void;
	appendMessage(conv: DshConversation, msg: UiMessage): void;
}

/** 门关闭（gated/closed）删除乐观消息：若 isStreaming 是调用方预置（带 existingOptimisticId）则回滚。 */
function cleanupGatedOptimistic(
	conv: DshConversation,
	existingOptimisticId: string | undefined,
	optimisticId: string | undefined,
): void {
	removeDshOptimisticMessage(conv, optimisticId);
	if (existingOptimisticId && conv.isStreaming) {
		conv.isStreaming = false;
		finishTurnTiming(conv);
	}
}

/** 当前是否处于非 open 门态（closed > gated > 工作区/目录失配）。 */
function blockedModeOf(host: DshPromptHost, conv: DshConversation, generation: number): "open" | "gated" | "closed" {
	const mode = host.deliveryModeOf(conv);
	if (mode === "gated" || mode === "closed") return mode;
	if (generation !== host.workspaceGeneration || conv.cwd !== host.cwd) return "gated";
	return "open";
}

export async function promptConvHost(
	host: DshPromptHost,
	conv: DshConversation,
	text: string,
	attachments?: PromptAttachment[],
	_queue = false,
	sysPrefix = "",
	existingOptimisticId?: string,
	clientTurnId?: string,
	deliveryTicket?: DshDeliveryTicket,
): Promise<void> {
	if (host.quiesceBlocked()) {
		cleanupGatedOptimistic(conv, existingOptimisticId, existingOptimisticId);
		// 带票据时抛给 ConversationDelivery 走 onDropped("failed")，由统一回执发 prompt_rejected。
		if (deliveryTicket) throw new Error("服务器正在排空（quiesce），投递被拒绝");
		if (clientTurnId)
			host.emit({
				type: "prompt_rejected",
				conversationId: conv.id,
				clientTurnId,
				text: (text ?? "").trim(),
			});
		host.flushSnapshot(true);
		return;
	}
	const entryMode = host.deliveryModeOf(conv);
	if (entryMode === "gated") {
		cleanupGatedOptimistic(conv, existingOptimisticId, existingOptimisticId);
		// 带票据时留在队首等门开重投，绝不重新 park（同 clientTurnId 会被幂等吞掉）。
		if (deliveryTicket) {
			deliveryTicket.accepted = false;
			host.flushSnapshot();
			return;
		}
		host.parkPrompt(conv, text, attachments, _queue, sysPrefix, clientTurnId);
		return;
	}
	if (entryMode === "closed") {
		cleanupGatedOptimistic(conv, existingOptimisticId, existingOptimisticId);
		if (deliveryTicket) deliveryTicket.accepted = false;
		else if (clientTurnId)
			host.emit({
				type: "prompt_rejected",
				conversationId: conv.id,
				clientTurnId,
				text: (text ?? "").trim(),
			});
		host.flushSnapshot();
		return;
	}
	const generation = host.workspaceGeneration;
	let optimisticId: string | undefined = existingOptimisticId;
	let followUpAdded = false;
	const settleBlocked = (): void => {
		cleanupGatedOptimistic(conv, existingOptimisticId, optimisticId);
		optimisticId = undefined;
		if (deliveryTicket) {
			deliveryTicket.accepted = false;
			return;
		}
		const mode = host.deliveryModeOf(conv);
		if (mode === "closed") {
			if (clientTurnId)
				host.emit({
					type: "prompt_rejected",
					conversationId: conv.id,
					clientTurnId,
					text: (text ?? "").trim(),
				});
			host.flushSnapshot();
			return;
		}
		// 不带票据时任何非 closed 阻断都重新停泊并回发 prompt_queued，不静默丢消息。
		host.parkPrompt(conv, text, attachments, _queue, sysPrefix, clientTurnId);
	};
	try {
		assertEngineWorkspaceSupported(host.sandboxes, conv.cwd, "dsh");
		startTurnTiming(conv);
		conv.promptedSinceActive = true;
		conv.lastEventAt = Date.now();
		if (conv.assignedGen !== host.runtimeGen) {
			try {
				await host.runtime.assignPreset(conv.sessionId, conv.agentPreset);
				conv.assignedGen = host.runtimeGen;
			} catch {}
		}
		if (blockedModeOf(host, conv, generation) !== "open") {
			settleBlocked();
			return;
		}
		await host.ensurePermissionDefault(conv);
		if (blockedModeOf(host, conv, generation) !== "open") {
			settleBlocked();
			return;
		}
		host.flushSnapshot();
		const allSkills = [
			...host.skillsCache.map((s) => ({
				name: s.name,
				description: s.description,
				filePath: "",
				dirPath: "",
			})),
			...discoverDiskSkills({ cwd: host.cwd, agentDir: host.agentDir }),
		];
		const scanResult = scanAtMentions(text, host.cwd, allSkills, attachments ?? []);
		const effectiveAttachments = [...(attachments ?? []), ...scanResult.detectedAttachments];
		const promptText = formatPromptWithSkills(text, scanResult.detectedSkills);

		const blocks = await host.buildContentBlocks(
			sysPrefix ? `${sysPrefix}${promptText}` : promptText,
			effectiveAttachments,
		);
		if (blockedModeOf(host, conv, generation) !== "open") {
			settleBlocked();
			return;
		}
		if (!optimisticId) {
			const optimistic = createDshOptimisticUserMessage(conv, text, attachments, clientTurnId);
			optimisticId = optimistic.id;
			host.appendMessage(conv, optimistic);
		}
		const alreadyStreaming = conv.isStreaming && !existingOptimisticId;
		if (!alreadyStreaming) {
			host.startDshTurnDiff(conv, optimisticId, text);
		}
		if (alreadyStreaming) {
			// 不在 RPC 返回时立即出队：真实出队只由 `agent/inbox/spliced` 事件驱动，避免与事件到达竞态。
			if (!conv.queue.followUp.includes(text)) {
				conv.queue.followUp.push(text);
				followUpAdded = true;
			}
			host.flushSnapshot();
			conv.promptInFlight = true;
			await host.sendRuntimePrompt(host.runtime, conv.sessionId, blocks);
			followUpAdded = false;
		} else {
			host.flushSnapshot();
			conv.promptInFlight = true;
			await host.sendRuntimePrompt(host.runtime, conv.sessionId, blocks);
		}
		if (!conv.presetLocked) {
			conv.presetLocked = true;
			host.emitConversations();
		}
	} catch (err) {
		// 失败即结束 starting 门相，避免后续停泊消息永远等不到排空点。
		conv.promptInFlight = false;
		if (existingOptimisticId) {
			conv.isStreaming = false;
			delete conv.turnTiming;
		} else if (!conv.isStreaming) {
			finishTurnTiming(conv);
		}
		removeDshOptimisticMessage(conv, optimisticId);
		optimisticId = undefined;
		if (followUpAdded) {
			const qIdx = conv.queue.followUp.indexOf(text);
			if (qIdx !== -1) conv.queue.followUp.splice(qIdx, 1);
		}
		const retired = err instanceof SessionRetiredError;
		if (!retired && !deliveryTicket) {
			host.emit({
				type: "notice",
				level: "error",
				text: `提示发送失败：${(err as Error).message}`,
				textEn: `Failed to send prompt: ${(err as Error).message}`,
			});
			if (clientTurnId)
				host.emit({
					type: "prompt_rejected",
					conversationId: conv.id,
					clientTurnId,
					text: (text ?? "").trim(),
				});
		}
		// 带票据的失败交给 ConversationDelivery：SessionRetiredError 由 deliverIntent 捕获转 gated，
		// 其余错误由 onDropped("failed") 统一回报并回发 prompt_rejected。
		if (deliveryTicket) throw err;
		// 无票据时退役会话重新停泊，等新 runtime/会话就绪后重投。
		if (retired) host.parkPrompt(conv, text, attachments, _queue, sysPrefix, clientTurnId);
	} finally {
		host.flushSnapshot();
		// starting 窗口内不提前 drain：等 session.status / turn/end 关闸后再排空停泊消息。
		if (!conv.promptInFlight) await host.drainDelivery(conv);
	}
}
