/**
 * Pi 子代理通信与父子咨询通道（Layer 3 / subagent 域）。
 *
 * 承载 `getPendingConsults`、`resolveCommunicationTarget`、`communicationProject`、
 * `communicationHost`、`communicate`、`deliverCommunication`、`answerConsult`、
 * `consultParent`、`escalateChildConsults`。
 */

import { normalizePathKey } from "../client-state.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import {
	answersFromMessage,
	conversationCommunication,
	formatCommunicationMessage,
	type CommunicationAction,
	type CommunicationArgs,
	type CommunicationEndpoint,
	type CommunicationEnvelope,
	type CommunicationHost,
} from "../conversation-communication.js";
import type { ConversationDelivery, DeliveryMode } from "../conversation-delivery.js";
import { conversationIdentity } from "../conversation-identity.js";
import { sameCwd } from "../orphan-manager.js";
import type { PendingQuestion, QuestionResult } from "../pending-question.js";
import { communicationAddress, consultWaitingParents } from "../pi-session-helpers.js";
import type { QuestionAnswer, UiQuestion } from "../protocol.js";
import { isSameOrSubpath, type SandboxManager } from "../sandbox-service.js";
import { restartSubagentTask } from "../subagent-task.js";
import type { PiSessionCore } from "./pi-session-core.js";

/** 通信域跨会话持有者最小视图 */
export interface PiSubagentCommOwnerLike {
	convs: Map<string, Conversation>;
	pendingQuestions: Map<string, PendingQuestion>;
	disposed: boolean;
	botExecution?: unknown;
	sandboxes: SandboxManager;
	getQuestionTimeoutSeconds: () => number;
	parentExecutionConv: (child: Conversation) => Conversation | undefined;
	subagentOwnerOf: (convId: string | undefined) => PiSubagentCommOwnerLike;
	subagentCurrentId: (convId: string) => string;
	registerQuestion: (q: PendingQuestion) => void;
	questionsChanged: () => void;
	scheduleSubagentCompletionNotice: (conv: Conversation) => void;
	checkWakeCircuitBreaker: (conv: Conversation, source: Conversation) => unknown;
	isWaitingOnUser: (convId: string) => boolean;
	sendNotice: (msg: { type: "notice"; level: "error" | "info" | "warning"; text: string; textEn?: string }) => void;
	deliveryModeOf: (conv: Conversation) => DeliveryMode;
	deliveryQueue: (conv: Conversation) => ConversationDelivery;
	drainDeliveries: (conv: Conversation) => Promise<void>;
	assertSubagentWorktreeAdmission: (conv: Conversation) => void;
	emitConversations: () => void;
	askUser: (questions: UiQuestion[], sig: { aborted?: boolean }, convId: string) => Promise<QuestionResult>;
	communicate: (
		selfId: string,
		action: CommunicationAction,
		args: CommunicationArgs,
		signal?: AbortSignal,
	) => Promise<any>;
	resolveCommunicationTarget: (senderId: string, to: string) => Conversation | undefined;
}

/** 通信域依赖接口 */
export interface PiSubagentCommDeps extends PiSessionCore {
	allOwners: () => Iterable<PiSubagentCommOwnerLike>;
	subagentOwnerOf: (convId: string | undefined) => PiSubagentCommOwnerLike;
	subagentCurrentId: (convId: string) => string;
	parentExecutionConv: (child: Conversation) => Conversation | undefined;
	submitText: (conv: Conversation, text: string, mode: DeliveryMode) => Promise<void>;
	commitCommunication: (conv: Conversation, envelope: CommunicationEnvelope) => void;
}

/** 定位通信端点当前所属的宿主与对话对象 */
export function runPiCommunicationHome(
	deps: PiSubagentCommDeps,
	endpoint: CommunicationEndpoint,
): { owner: PiSubagentCommOwnerLike; conv: Conversation } {
	for (const owner of deps.allOwners()) {
		if (owner.convs.get(endpoint.id) === endpoint && !owner.disposed) {
			return { owner, conv: endpoint as Conversation };
		}
	}
	throw new Error("Communication conversation is no longer available");
}

/** 列出指定父对话收到的所有待回答子代理咨询 */
export function runPiGetPendingConsults(
	deps: PiSubagentCommDeps,
	parentId: string,
): Array<{ runId: string; requestId: string; questions: UiQuestion[] }> {
	const parentOwner = deps.subagentOwnerOf(parentId);
	const currentParentId = deps.subagentCurrentId(parentId);
	const parent = parentOwner.convs.get(currentParentId);
	if (!parent) return [];
	const result: Array<{ runId: string; requestId: string; questions: UiQuestion[] }> = conversationCommunication
		.incomingRequests(parent)
		.map((request) => {
			const source = conversationCommunication.requestSource(request.requestId);
			return { ...request, runId: source ? conversationIdentity(source) : request.runId };
		});
	for (const owner of deps.allOwners()) {
		for (const request of owner.pendingQuestions.values()) {
			const child = owner.convs.get(request.conversationId);
			if (conversationCommunication.pendingQuestion(request.id)) continue;
			if (
				!request.settled &&
				request.audience === "parent" &&
				child &&
				owner.parentExecutionConv(child) === parent &&
				sameCwd(child.cwd, parent.cwd)
			) {
				result.push({ runId: conversationIdentity(child), requestId: request.id, questions: request.questions });
			}
		}
	}
	return result;
}

/** 解析通信目标（parent / root / exec-* / id） */
export function runPiResolveCommunicationTarget(
	deps: PiSubagentCommDeps,
	senderId: string,
	to: string,
): Conversation | undefined {
	const owner = deps.subagentOwnerOf(senderId);
	const sender = owner.convs.get(deps.subagentCurrentId(senderId));
	if (!sender) return undefined;
	if (to === "parent") return owner.parentExecutionConv(sender);
	if (to === "root") {
		let root = sender;
		const seen = new Set<Conversation>();
		while (root.parentId && !seen.has(root)) {
			seen.add(root);
			const parent = owner.parentExecutionConv(root);
			if (!parent) break;
			root = parent;
		}
		return root;
	}
	if (to.startsWith("exec-")) {
		for (const candidate of deps.allOwners()) {
			for (const conv of candidate.convs.values()) if (communicationAddress(conv) === to) return conv;
		}
		return undefined;
	}
	const local = owner.convs.get(to);
	if (local) return local;
	const matches = [...deps.allOwners()].flatMap((candidate) =>
		[...candidate.convs.values()].filter((conv) => conv.id === to),
	);
	if (matches.length > 1)
		throw new Error("Ambiguous conversation ID; use the communication address from the received message");
	if (matches.length === 1) return matches[0];
	const targetOwner = owner.subagentOwnerOf(to);
	return targetOwner.convs.get(targetOwner.subagentCurrentId(to));
}

/** 计算通信端点所属的规范项目键 */
export function runPiCommunicationProject(deps: PiSubagentCommDeps, endpoint: CommunicationEndpoint): string {
	const home = runPiCommunicationHome(deps, endpoint);
	let conv = home.conv;
	const seen = new Set<Conversation>();
	while (!seen.has(conv)) {
		seen.add(conv);
		if (!conv.parentId) break;
		const parent = deps.parentExecutionConv(conv);
		if (!parent) break;
		conv = parent;
	}
	if (conv.subagentWorktree && isSameOrSubpath(conv.cwd, conv.subagentWorktree.worktreePath))
		return normalizePathKey(conv.subagentWorktree.mainRepoPath);
	return normalizePathKey(conv.cwd);
}

/** 构造对话间通信宿主实现 */
export function runPiBuildCommunicationHost(deps: PiSubagentCommDeps): CommunicationHost {
	const host: CommunicationHost = {
		projectKey: (endpoint) => runPiCommunicationProject(deps, endpoint),
		address: (endpoint) => communicationAddress(endpoint),
		listRecipients: (sender) => {
			const result: { address: string; id: string; title?: string }[] = [];
			for (const owner of deps.allOwners()) {
				for (const conv of owner.convs.values()) {
					try {
						host.authorize(sender, conv, "send");
					} catch {
						continue;
					}
					result.push({ address: communicationAddress(conv), id: conv.id, title: conv.title });
					if (result.length >= 256) return result;
				}
			}
			return result;
		},
		resolveTarget: (senderId, to) => runPiResolveCommunicationTarget(deps, senderId, to),
		authorize: (sender, target) => {
			const from = runPiCommunicationHome(deps, sender);
			const to = runPiCommunicationHome(deps, target);
			if (!sameCwd(runPiCommunicationProject(deps, sender), runPiCommunicationProject(deps, target)))
				throw new Error("Cross-project communication is not allowed");
			if (from.owner.botExecution !== to.owner.botExecution)
				throw new Error("Communication cannot cross Bot execution boundaries");
			const fromSandbox = from.owner.sandboxes.getExecutionIdentity(from.conv.cwd);
			const toSandbox = to.owner.sandboxes.getExecutionIdentity(to.conv.cwd);
			if (fromSandbox?.id !== toSandbox?.id) throw new Error("Communication cannot cross sandbox boundaries");
		},
		deliver: (target, envelope, signal, sender) => runPiDeliverCommunication(deps, target, envelope, signal, sender),
		askUser: (sender, question) => {
			const home = runPiCommunicationHome(deps, sender);
			question.conversationId = home.conv.id;
			question.audience = "user";
			home.owner.registerQuestion(question);
			home.owner.questionsChanged();
		},
		onRequest: (sender, _target, question) => {
			const home = runPiCommunicationHome(deps, sender);
			home.owner.registerQuestion(question);
			question.subscribeSettled(() => {
				try {
					const receiver = runPiCommunicationHome(deps, _target);
					if (receiver.conv.notifyOnDone === "manual") receiver.owner.scheduleSubagentCompletionNotice(receiver.conv);
				} catch {}
			});
			home.owner.questionsChanged();
		},
	};
	return host;
}

/** 执行对话间通信动作 */
export async function runPiCommunicate(
	deps: PiSubagentCommDeps,
	selfId: string,
	action: CommunicationAction,
	args: CommunicationArgs,
	signal?: AbortSignal,
) {
	const senderOwner = deps.subagentOwnerOf(selfId);
	const sender = senderOwner.convs.get(senderOwner.subagentCurrentId(selfId));
	if (!sender) throw new Error("Communication sender is no longer available");
	const result = await conversationCommunication.communicate(
		runPiBuildCommunicationHost(deps),
		sender,
		action,
		{
			...args,
			...(action === "request" && args.timeoutSeconds === undefined
				? { timeoutSeconds: runPiCommunicationHome(deps, sender).owner.getQuestionTimeoutSeconds() }
				: {}),
		},
		signal,
	);
	if (action === "read" && sender.notifyOnDone === "manual")
		runPiCommunicationHome(deps, sender).owner.scheduleSubagentCompletionNotice(sender);
	return result;
}

/** 向目标对话投递一条协作信封 */
export async function runPiDeliverCommunication(
	deps: PiSubagentCommDeps,
	target: CommunicationEndpoint,
	envelope: CommunicationEnvelope,
	signal?: AbortSignal,
	sender?: CommunicationEndpoint,
): Promise<"queued" | "delivered"> {
	if (signal?.aborted) throw new Error("Communication aborted");
	const { owner, conv } = runPiCommunicationHome(deps, target);
	const source = sender
		? runPiCommunicationHome(deps, sender).conv
		: runPiResolveCommunicationTarget(deps, conv.id, envelope.senderId);
	if (!source) throw new Error("Communication sender is no longer available");
	const host = runPiBuildCommunicationHost(deps);
	host.authorize(source, conv, envelope.action);
	if (envelope.action === "request" && consultWaitingParents.has(conv)) return "queued";
	const circuit = owner.checkWakeCircuitBreaker(conv, source);
	if (circuit || owner.isWaitingOnUser(conv.id)) {
		if (envelope.requestId)
			await conversationCommunication.communicate(host, conv, "escalate", { requestId: envelope.requestId });
		else
			owner.sendNotice({
				type: "notice",
				level: "info",
				text: "对话收到一条待处理协作消息，自动唤醒已暂停。",
				textEn: "A conversation has a queued collaboration message; automatic wake is paused.",
			});
		return "queued";
	}
	const mode = owner.deliveryModeOf(conv);
	if (mode === "closed") throw new Error("Communication target conversation is gone");
	const text = formatCommunicationMessage(envelope, source);
	if (envelope.requestId) {
		conv.queuedSteeringRequestIds = conv.queuedSteeringRequestIds ?? new Set<string>();
		conv.queuedSteeringRequestIds.add(envelope.requestId);
	}
	if (mode === "gated") {
		const queue = owner.deliveryQueue(conv);
		if (
			!queue.park({
				tag: `comm:${envelope.id}`,
				kind: "communication",
				text,
				items: [envelope],
				createdAt: Date.now(),
			})
		)
			throw new Error("Communication target is not accepting messages");
		void owner.drainDeliveries(conv);
		return "queued";
	}
	owner.assertSubagentWorktreeAdmission(conv);
	if (conv.subagentTaskStopped) throw new Error("Communication target task was stopped");
	if (mode === "idle") {
		if (conv.isSubagent && (conv.subagentDoneNotified || conv.subagentConsumedByParent)) {
			conv.subagentDoneNotified = false;
			conv.subagentConsumedByParent = false;
			conv.subagentRunGeneration = (conv.subagentRunGeneration ?? 0) + 1;
			if (conv.subagentTask) conv.subagentTask = restartSubagentTask(conv.subagentTask);
		}
		conv.autonomousTurnsWithoutUser = (conv.autonomousTurnsWithoutUser ?? 0) + 1;
		conv.wakeReason = "other";
		conv.wakeTurnHadAction = false;
	}
	void deps.submitText(conv, text, mode).then(
		() => deps.commitCommunication(conv, envelope),
		(error) => {
			owner.sendNotice({
				type: "notice",
				level: "warning",
				text: "协作消息投递失败，已保留在收件箱。",
				textEn: "Collaboration delivery failed; the message remains in the inbox.",
			});
			console.warn("[communication] delivery failed", error);
			if (envelope.requestId) conv.queuedSteeringRequestIds?.delete(envelope.requestId);
		},
	);
	owner.emitConversations();
	return "queued";
}

/** 回答或升级一条子代理咨询 */
export function runPiAnswerConsult(
	deps: PiSubagentCommDeps,
	selfId: string,
	runId: string,
	requestId: string,
	answers?: QuestionAnswer[],
	message?: string,
): unknown {
	const parentOwner = deps.subagentOwnerOf(selfId);
	const parent = parentOwner.convs.get(deps.subagentCurrentId(selfId));
	const owner = deps.subagentOwnerOf(runId);
	const child = owner.convs.get(deps.subagentCurrentId(runId));
	const text = typeof message === "string" && message.trim() ? message : undefined;
	if (parent && child && conversationCommunication.requestSource(requestId) === child) {
		if (owner.parentExecutionConv(child) !== parent)
			return { ok: false, error: "Only the direct parent may use the compatibility answer action." };
		if (answers === undefined && !text) return runPiCommunicate(deps, parent.id, "escalate", { requestId });
		return runPiCommunicate(deps, parent.id, "reply", {
			requestId,
			...(answers === undefined ? { message: text } : { answers }),
		});
	}
	const request = owner.pendingQuestions.get(requestId);
	if (
		!parent ||
		!child ||
		owner.parentExecutionConv(child) !== parent ||
		!sameCwd(parent.cwd, child.cwd) ||
		!request ||
		request.settled ||
		request.conversationId !== child.id ||
		request.audience !== "parent"
	) {
		return { ok: false, error: "Only the direct parent may answer or escalate its pending consult." };
	}
	if (answers !== undefined) request.resolve(answers);
	else if (text) request.resolve(answersFromMessage(text, request.questions) ?? null);
	else {
		request.audience = "user";
		owner.questionsChanged();
	}
	return { ok: true };
}

/** 子代理向直接父对话发起咨询 */
export async function runPiConsultParent(
	deps: PiSubagentCommDeps,
	selfId: string,
	questions: UiQuestion[],
	signal?: AbortSignal,
): Promise<QuestionResult> {
	const owner = deps.subagentOwnerOf(selfId);
	const child = owner.convs.get(deps.subagentCurrentId(selfId));
	if (!child?.isSubagent || owner.disposed || signal?.aborted) return Promise.resolve(null);
	const parent = child.parentId ? owner.resolveCommunicationTarget(child.id, "parent") : undefined;
	if (!parent) return owner.askUser(questions, signal ?? { aborted: false }, child.id);
	const result = await owner.communicate(child.id, "request", { to: "parent", questions }, signal);
	return "result" in result ? result.result : null;
}

/** 将指定父对话名下所有挂起的子代理咨询升级给用户 */
export function runPiEscalateChildConsults(deps: PiSubagentCommDeps, parentId: string): void {
	const parent = deps.convs.get(parentId);
	if (!parent) return;
	for (const owner of deps.allOwners()) {
		let changed = false;
		for (const request of owner.pendingQuestions.values()) {
			const child = owner.convs.get(request.conversationId);
			if (
				!request.settled &&
				request.audience === "parent" &&
				child &&
				owner.parentExecutionConv(child) === parent &&
				sameCwd(parent.cwd, child.cwd)
			) {
				request.audience = "user";
				changed = true;
			}
		}
		if (changed) owner.questionsChanged();
	}
}
