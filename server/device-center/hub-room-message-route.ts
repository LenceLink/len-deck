import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Request, Response } from "express";
import type { DeviceExecutionMode, DeviceWorkContract } from "../protocol.js";
import { BOT_QUEUE_MAX_PENDING, queuePriorityForCreation } from "./bot-queue.js";
import { computeAttenuatedTools } from "./bot-execution.js";
import { assertNoApplyingIntegration } from "./delivery-authority.js";
import type { DeviceExecutionSettings } from "./execution-settings.js";
import { groupMentionTargets, groupTaskContext, type GroupTaskContext } from "./group-context.js";
import { nextRouterAction, queueRouterJob, type RouterJob } from "./group-router.js";
import {
	advanceConversationTask,
	establishConversation,
	recordConversationTurn,
	trimClosedConversations,
	trimConversationHistory,
	trimRoomReceipts,
} from "./hub-conversations.js";
import { validateResourceLocks } from "./hub-locks.js";
import { taskBotIdentity } from "./task-bot-snapshot.js";
import { dispatchGroupWebhook } from "./hub-webhooks.js";
import {
	hashSecret,
	isTerminal,
	publicTask,
	taskHasImmutableEvidence,
	taskPending,
	type Bot,
	type DeviceHubStore,
	type Handoff,
	type HubState,
	type HubTask,
} from "./store.js";
import {
	isRecoveringTask,
	settleTaskDependencies,
	type TaskSettlementContext,
	type TaskSettlementEffects,
} from "./task-settlement.js";
import { createWorkContract } from "./work-contract.js";

/** 群消息路由需要的调用方身份最小投影。 */
export interface RoomRouteIdentity {
	device: { id: string; name: string };
	account: { id: string; username: string };
}

export interface RoomMessageRouteDeps {
	store: DeviceHubStore;
	account: (req: IncomingMessage) => { id: string; username: string };
	agents: {
		has(req: IncomingMessage): boolean;
		get(req: IncomingMessage): RoomRouteIdentity | undefined;
	};
	users: {
		get(req: IncomingMessage): RoomRouteIdentity | undefined;
	};
	routerSources: WeakMap<Request, RouterJob>;
	currentSettings: () => DeviceExecutionSettings;
	getHistoryLimit: () => number;
	deliveredTasks: Set<string>;
	ownBot: (req: Request, state: HubState) => Bot | undefined;
	validBot: (state: HubState, id: string, accountId: string) => Bot | undefined;
	settlementContext: () => TaskSettlementContext;
	publishSettlementEffects: (result: TaskSettlementEffects, dispatch?: boolean) => Promise<void>;
	deliverTask: (task: HubTask, context?: GroupTaskContext) => Promise<void>;
	text: (value: unknown, max?: number) => string;
	ids: (value: unknown) => string[];
	handoff: (value: unknown) => Handoff | undefined;
	fail: (status: number, message: string, code?: string) => never;
}

/**
 * 群组消息投递路由（消息 / 任务 / 会话消息统一入口）。
 * 事务内完成幂等、契约、派发预算、队列上限、会话推进与依赖结算，事务外触发投递与结算副作用。
 */
export function createPostRoomMessageHandler(deps: RoomMessageRouteDeps) {
	const {
		store,
		account,
		agents,
		users,
		routerSources,
		currentSettings,
		getHistoryLimit,
		deliveredTasks,
		ownBot,
		validBot,
		settlementContext,
		publishSettlementEffects,
		deliverTask,
		text,
		ids,
		handoff,
	} = deps;

	// 包装为显式 never 函数声明，保证 TS 控制流能识别 fail 之后的窄化。
	function fail(status: number, message: string, code?: string): never {
		return deps.fail(status, message, code);
	}

	const postRoomMessage = async (req: Request, res: Response) => {
		const owner = account(req);
		const routerSource = routerSources.get(req);
		const content = text(req.body?.text);
		const conversationApi = req.path.includes("/conversations");
		const conversationId = req.params.conversationId;
		const kind = req.body?.kind ?? "message";
		const settings = currentSettings();
		if (!["message", "request", "reply"].includes(kind)) fail(400, "Invalid message kind");
		const requestId =
			req.body?.requestId === undefined
				? kind === "request"
					? randomUUID()
					: undefined
				: text(req.body.requestId, 128);
		if (kind === "reply" && !requestId) fail(400, "Reply requires requestId");
		const targets = ids(
			conversationApi ? (conversationId ? [] : [text(req.body?.targetBotId, 128)]) : (req.body?.targetBotIds ?? []),
		);
		const transfer = handoff(req.body?.handoff);
		const parentTaskId = req.body?.parentTaskId === undefined ? undefined : text(req.body.parentTaskId, 128);
		const attentionId = req.body?.attentionId === undefined ? undefined : text(req.body.attentionId, 128);
		const key = req.body?.idempotencyKey === undefined ? randomUUID() : text(req.body.idempotencyKey, 128);
		const planOnly = req.body?.planOnly === true;
		const replyToMessageId =
			req.body?.replyToMessageId === undefined ? undefined : text(req.body.replyToMessageId, 128);
		const dependsOnTaskId = req.body?.dependsOnTaskId === undefined ? undefined : text(req.body.dependsOnTaskId, 128);
		let resourceLocks: string[] | undefined;
		try {
			if (req.body?.resourceLocks !== undefined) {
				resourceLocks = validateResourceLocks(req.body.resourceLocks);
			}
		} catch (err) {
			fail(400, err instanceof Error ? err.message : "Invalid resourceLocks");
		}

		if (
			req.body?.contract !== undefined &&
			(!req.body.contract || typeof req.body.contract !== "object" || Array.isArray(req.body.contract))
		)
			fail(400, "Contract input must be a non-null object");
		const rawExecutionMode = req.body?.executionMode;
		const contractExecutionMode = req.body?.contract?.executionMode;
		if (contractExecutionMode !== undefined && contractExecutionMode !== "chat" && contractExecutionMode !== "code")
			fail(400, "Invalid contract executionMode: must be 'chat' or 'code'");
		if (
			rawExecutionMode !== undefined &&
			contractExecutionMode !== undefined &&
			rawExecutionMode !== contractExecutionMode
		) {
			fail(400, "executionMode conflicts with contract.executionMode.");
		}
		const executionMode: DeviceExecutionMode = rawExecutionMode ?? contractExecutionMode ?? "chat";
		if (rawExecutionMode !== undefined && rawExecutionMode !== "chat" && rawExecutionMode !== "code") {
			fail(400, "Invalid executionMode: must be 'chat' or 'code'");
		}

		let contract: DeviceWorkContract | undefined;
		if (req.body?.contract !== undefined || executionMode === "code") {
			try {
				const stableFallbackId = `contract-${createHash("sha256").update(`${owner.id}:${req.params.id}:${key}`).digest("hex").slice(0, 16)}`;
				contract = createWorkContract(
					{
						id: req.body?.contract?.id ?? stableFallbackId,
						...(req.body?.contract ?? {}),
						executionMode,
					},
					content,
				);
			} catch (err) {
				fail(400, err instanceof Error ? err.message : "Invalid work contract");
			}
		}

		const fingerprintFields = {
			content,
			attentionId,
			targets,
			conversationId,
			kind,
			requestId: req.body?.requestId,
			transfer,
			parentTaskId,
			planOnly,
			replyToMessageId,
			resourceLocks,
			executionMode,
			contractDigest: contract?.digest,
			contractId: contract?.id,
			contractRevision: contract?.revision,
			sourceDeviceId: (agents.get(req) ?? users.get(req))?.device.id,
			sourceBotId: agents.has(req) ? req.body?.sourceBotId : undefined,
			senderType: routerSource ? "router" : agents.has(req) ? "bot" : "human",
		};
		const fingerprint = hashSecret(JSON.stringify(fingerprintFields));
		const legacyFingerprint =
			executionMode === "chat" && !contract
				? hashSecret(JSON.stringify({ ...fingerprintFields, executionMode: undefined }))
				: undefined;
		const matchesFingerprint = (stored: string | undefined) =>
			stored === fingerprint || (legacyFingerprint !== undefined && stored === legacyFingerprint);
		const result = await store.transact((draft) => {
			const room = draft.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!room) fail(404, "Room missing");
			if (routerSource)
				nextRouterAction(
					draft,
					{
						accountId: owner.id,
						jobId: routerSource.id,
						deviceId: routerSource.deviceId!,
						leaseToken: routerSource.leaseToken!,
					},
					Date.now(),
				);
			const source = ownBot(req, draft);
			const userSource = users.get(req)?.device;
			let conversation = conversationId
				? draft.conversations.find((c) => c.id === conversationId && c.roomId === room.id && c.accountId === owner.id)
				: undefined;
			if (conversationId && !conversation) fail(404, "Conversation missing");
			if (conversation?.closed) fail(409, "Conversation is closed");
			if (conversation) {
				const bot = validBot(draft, conversation.botId, owner.id);
				if (!bot || bot.revision !== conversation.botRevision || bot.deviceId !== conversation.deviceId)
					fail(409, "Conversation Bot configuration changed");
				targets.push(conversation.botId);
			}
			if (source && !room.botIds.includes(source.id)) fail(403, "Source Bot is not a room member");
			if (replyToMessageId && !draft.messages.some((m) => m.id === replyToMessageId && m.roomId === room.id))
				fail(400, "Reply target message is not in this room");
			if (dependsOnTaskId && !draft.tasks.some((m) => m.id === dependsOnTaskId && m.roomId === room.id))
				fail(400, "Dependency target task is not in this room");
			const depTask = dependsOnTaskId ? draft.tasks.find((t) => t.id === dependsOnTaskId) : undefined;
			const dependencyActive = Boolean(depTask);
			const canParseMentions =
				!routerSource && (!source || settings.allowBotMentions) && !conversationApi && !conversation && !targets.length;
			if (canParseMentions)
				targets.push(...groupMentionTargets(content, room, draft.bots, settings.botMentionBudgetPerTurn));
			if (targets.some((id) => !room.botIds.includes(id) || !validBot(draft, id, owner.id)))
				fail(400, "Invalid target Bot");
			if (
				source &&
				targets.length &&
				!draft.tasks.some(
					(t) =>
						t.id === parentTaskId &&
						t.botId === source.id &&
						t.accountId === owner.id &&
						t.roomId === room.id &&
						(t.status === "running" || isTerminal(t.status)),
				)
			)
				fail(400, "Device dispatch requires its own bound parent task");
			{
				const prior = draft.conversationMessages.find(
					(m) =>
						conversationId !== undefined &&
						m.conversationId === conversationId &&
						m.idempotencyKey === key &&
						draft.conversations.some(
							(c) => c.id === m.conversationId && c.roomId === room.id && c.accountId === owner.id,
						),
				);
				if (prior) {
					if (!matchesFingerprint(prior.fingerprint)) fail(409, "Idempotency key reused");
					const priorTask = draft.tasks.find((t) => t.id === prior.taskId);
					if (priorTask) {
						if (
							priorTask.contract?.digest !== contract?.digest ||
							priorTask.contract?.revision !== contract?.revision ||
							(priorTask.executionMode ?? "chat") !== executionMode
						) {
							fail(409, "Idempotency key reused with different contract");
						}
					}
					return {
						message: draft.messages.find((m) => m.taskIds.includes(prior.taskId)),
						tasks: draft.tasks.filter((t) => t.id === prior.taskId),
						duplicate: true,
					};
				}
			}
			const receipt = draft.receipts.find((r) => r.roomId === room.id && r.accountId === owner.id && r.key === key);
			if (receipt) {
				if (!matchesFingerprint(receipt.fingerprint)) fail(409, "Idempotency key reused");
				const priorReceiptTask = draft.tasks.find((t) =>
					draft.messages.find((m) => m.id === receipt.messageId)?.taskIds.includes(t.id),
				);
				if (priorReceiptTask) {
					if (
						priorReceiptTask.contract?.digest !== contract?.digest ||
						priorReceiptTask.contract?.revision !== contract?.revision ||
						(priorReceiptTask.executionMode ?? "chat") !== executionMode
					) {
						fail(409, "Idempotency key reused with different contract");
					}
				}
				return {
					message: draft.messages.find((m) => m.id === receipt.messageId),
					tasks: draft.tasks.filter((t) =>
						draft.messages.find((m) => m.id === receipt.messageId)?.taskIds.includes(t.id),
					),
					duplicate: true,
				};
			}

			if (contract) {
				assertNoApplyingIntegration(draft, owner.id, room.id, undefined, contract.id);
				const existingTasks = draft.tasks.filter(
					(t) => t.roomId === room.id && t.accountId === owner.id && t.contract?.id === contract!.id,
				);
				if (
					existingTasks.some(
						(t) => t.contract!.revision === contract.revision && t.contract!.digest !== contract.digest,
					)
				)
					fail(409, "Contract id and revision already bind different content");
				if (
					existingTasks.some(
						(t) =>
							t.contract!.revision < contract.revision && (!isTerminal(t.status) || isRecoveringTask(t, Date.now())),
					)
				)
					fail(409, "Cannot advance contract revision while an older revision is active");
				if (depTask?.contract?.id === contract.id && depTask.contract.revision !== contract.revision)
					fail(409, "A contract revision cannot inherit acceptance from a different revision");
				for (const existing of existingTasks) {
					if (existing.contract && existing.contract.revision > contract.revision) {
						fail(
							409,
							`Contract '${contract.id}' already has a newer revision ${existing.contract.revision} (cannot submit older revision ${contract.revision})`,
						);
					}
				}
			}
			if (
				!source &&
				!routerSource &&
				!conversationApi &&
				!targets.length &&
				!room.router?.enabled &&
				room.primaryBotId
			) {
				if (!room.botIds.includes(room.primaryBotId) || !validBot(draft, room.primaryBotId, owner.id))
					fail(400, "Primary Bot is unavailable");
				targets.push(room.primaryBotId);
				const bot = validBot(draft, room.primaryBotId, owner.id)!;
				conversation = draft.conversations
					.filter(
						(entry) =>
							entry.roomId === room.id &&
							entry.accountId === owner.id &&
							entry.botId === bot.id &&
							!entry.closed &&
							entry.botRevision === bot.revision &&
							entry.deviceId === bot.deviceId,
					)
					.sort((a, b) => b.updatedAt - a.updatedAt)[0];
			}
			if (attentionId) {
				if (source || !conversationId || !conversation || conversation.attention?.id !== attentionId)
					fail(409, "Question changed or already answered");
				delete conversation.attention;
			}
			if (kind === "reply") {
				const request = draft.conversationMessages.find(
					(m) =>
						m.kind === "request" &&
						m.requestId === requestId &&
						draft.conversations.some(
							(c) => c.id === m.conversationId && c.roomId === room.id && c.accountId === owner.id,
						),
				);
				const requestedConversation = draft.conversations.find((c) => c.id === request?.conversationId);
				if (
					!request ||
					!requestedConversation ||
					source?.id !== requestedConversation.botId ||
					!conversation ||
					conversation.botId !== request.sourceBotId ||
					conversation.id !== draft.tasks.find((t) => t.id === request.taskId)?.sourceConversationId ||
					draft.tasks.find((t) => t.id === parentTaskId)?.conversationId !== request.conversationId
				)
					fail(403, "Reply must address the original requester from the requested Bot");
				if (draft.tasks.some((t) => t.resultOfTaskId === request.taskId)) fail(409, "Request already completed");
				if (
					draft.conversationMessages.some(
						(m) =>
							m.kind === "reply" &&
							m.requestId === requestId &&
							m.idempotencyKey !== key &&
							draft.conversations.some((c) => c.id === m.conversationId && c.roomId === room.id),
					)
				)
					fail(409, "Request already answered");
			}
			if (
				parentTaskId &&
				!draft.tasks.some(
					(t) =>
						t.id === parentTaskId &&
						t.roomId === room.id &&
						t.accountId === owner.id &&
						(isTerminal(t.status) || (source?.id === t.botId && t.status === "running")),
				)
			)
				fail(400, "Parent task must be terminal or the source device's running task in this room");
			if (
				kind === "request" &&
				draft.conversationMessages.some(
					(m) =>
						m.kind === "request" &&
						m.requestId === requestId &&
						draft.conversations.some((c) => c.id === m.conversationId && c.roomId === room.id),
				)
			)
				fail(409, "Request ID already exists");
			const parent = parentTaskId ? draft.tasks.find((t) => t.id === parentTaskId) : undefined;
			if (source && targets.length && (!parent || parent.botId !== source.id))
				fail(400, "Device dispatch requires its own running or terminal parent task");
			const priorRouterTaskId = routerSource
				? draft.messages.find((m) => m.routerJobId === routerSource.id && m.taskIds?.length)?.taskIds?.[0]
				: undefined;
			const priorRouterTask = priorRouterTaskId ? draft.tasks.find((t) => t.id === priorRouterTaskId) : undefined;
			const root = parent
				? draft.tasks.find((t) => t.id === (parent.rootTaskId ?? parent.id))
				: priorRouterTask
					? draft.tasks.find((t) => t.id === (priorRouterTask.rootTaskId ?? priorRouterTask.id))
					: undefined;
			if ((parent || priorRouterTaskId) && targets.length && !root) fail(409, "Dispatch root expired");
			const depth = parent ? (parent.dispatchDepth ?? 0) + 1 : (priorRouterTask?.dispatchDepth ?? 0);
			if (planOnly && targets.some((id) => !validBot(draft, id, owner.id)?.tools?.includes("plan_update")))
				fail(409, "Planning requires plan_update authorization in each Bot tool allowlist");
			if (targets.length && depth > settings.maxDispatchDepth) fail(409, "Dispatch depth exhausted");
			if (targets.length && (root?.dispatchCount ?? 0) + targets.length > settings.maxDispatchBudget)
				fail(409, "Dispatch budget exhausted");
			if (root && targets.length) root.dispatchCount = (root.dispatchCount ?? 0) + targets.length;
			// 队列上限：targets 到这里才最终确定（含主 Bot 兜底与 @ 提及），积压太多就先拒绝。
			for (const botId of targets) {
				const pending = draft.tasks.filter(
					(task) =>
						task.botId === botId &&
						task.status === "queued" &&
						task.blockReason === "bot_busy" &&
						!task.leaseToken &&
						!deliveredTasks.has(task.id),
				).length;
				if (pending >= BOT_QUEUE_MAX_PENDING)
					fail(
						429,
						`这个 Bot 的排队已满（${BOT_QUEUE_MAX_PENDING} 个任务在等），等前面的跑完再派 / Bot queue is full (${BOT_QUEUE_MAX_PENDING} pending)`,
						"BOT_QUEUE_FULL",
					);
			}
			if (draft.tasks.filter((t) => t.roomId === room.id && taskPending(t)).length + targets.length > getHistoryLimit())
				fail(409, "Too many active tasks");
			if (
				!conversation &&
				draft.conversations.filter((c) => c.roomId === room.id && !c.closed).length + targets.length > getHistoryLimit()
			)
				fail(409, "Too many open conversations; stop or delete conversations to free capacity");
			const now = Date.now();
			const rootId = root?.id ?? randomUUID();
			const isPipeline = targets.length > 1 && (req.body?.pipeline === true || content.includes("->"));
			const tasks: HubTask[] = targets.map((botId, index) => {
				const targetBot = validBot(draft, botId, owner.id)!;
				let attenuatedTools: string[] | undefined;
				if (source) {
					const rawSourceTools = source.tools ?? [];
					const sourceTools = parent?.attenuatedTools
						? rawSourceTools.filter((t) => !parent.attenuatedTools!.includes(t))
						: rawSourceTools;
					const attenuated = computeAttenuatedTools(sourceTools, targetBot.tools ?? []);
					if (attenuated.length > 0) {
						attenuatedTools = attenuated;
					}
				}
				const isWaitingInPipeline = isPipeline && index > 0;
				return {
					id: !root && index === 0 ? rootId : randomUUID(),
					rootTaskId: rootId,
					dispatchDepth: depth,
					...(!root && index === 0 ? { dispatchCount: targets.length } : {}),
					attemptId: randomUUID(),
					roomId: room.id,
					accountId: owner.id,
					botId,
					deviceId: targetBot.deviceId,
					...taskBotIdentity(targetBot),
					...(source ? { sourceBotId: source.id } : {}),
					text: content,
					status: isWaitingInPipeline
						? ("waiting" as const)
						: dependencyActive
							? ("waiting" as const)
							: ("queued" as const),
					...(isWaitingInPipeline
						? {
								blockReason: "dependency" as const,
								blockReasonDetail: "",
							}
						: dependencyActive
							? {
									blockReason: "dependency_waiting" as const,
									blockReasonDetail: `Waiting for dependency task ${dependsOnTaskId}`,
									dependsOnTaskId,
								}
							: dependsOnTaskId
								? { dependsOnTaskId }
								: {}),
					createdAt: now,
					updatedAt: now,
					...(resourceLocks && resourceLocks.length ? { resourceLocks } : {}),
					...(planOnly ? { planOnly: true, plan: { state: "draft", steps: [] } } : {}),
					...(transfer ? { handoff: transfer } : {}),
					...(parentTaskId ? { parentTaskId } : {}),
					...(attenuatedTools ? { attenuatedTools } : {}),
					executionMode,
					...(contract ? { contract } : {}),
					queuePriority: queuePriorityForCreation({
						direct: room.kind === "direct",
						origin: routerSource ? "router" : source ? "work_item" : "human",
					}),
					origin: routerSource ? "router" : source ? "work_item" : "human",
				};
			});
			if (isPipeline) {
				for (let i = 1; i < tasks.length; i++) {
					const prev = tasks[i - 1];
					tasks[i].dependsOnTaskId = prev.id;
					tasks[i].blockReason = "dependency";
					tasks[i].blockReasonDetail = `Waiting for prior pipeline task ${prev.id} (@${prev.botId})`;
				}
			}
			for (const task of tasks) {
				task.kind = kind;
				task.sourceConversationId = parent?.conversationId;
				task.requestId = requestId;
				const targetConv =
					conversation && conversation.botId === task.botId
						? conversation
						: !source && !conversationApi && req.body?.newConversation !== true
							? draft.conversations
									.filter(
										(entry) =>
											entry.roomId === room.id &&
											entry.accountId === owner.id &&
											entry.botId === task.botId &&
											!entry.closed &&
											entry.botRevision === task.botRevision &&
											entry.deviceId === task.deviceId,
									)
									.sort((a, b) => b.updatedAt - a.updatedAt)[0]
							: undefined;
				if (targetConv) {
					task.conversationId = targetConv.id;
					task.resume = task.executionMode !== "code";
					advanceConversationTask(draft, targetConv, task);
					targetConv.rootTaskId = task.rootTaskId!;
					targetConv.updatedAt = now;
					targetConv.dispatchDepth = depth;
				} else establishConversation(draft, task);
				recordConversationTurn(draft, task, key, fingerprint);
			}
			const messageText = isPipeline
				? `${content}\n\n⛓️ **[流水线编排 / Pipeline Execution]**: ${targets.map((id) => `@${id}`).join(" ➔ ")}`
				: content;
			const message = {
				id: randomUUID(),
				roomId: room.id,
				accountId: owner.id,
				text: messageText,
				...(routerSource ? { routerJobId: routerSource.id } : {}),
				sender: routerSource
					? { type: "router" as const, id: `router:${room.id}`, name: "群组 AI", sourceDeviceId: routerSource.deviceId }
					: source
						? { type: "bot" as const, id: source.id, name: source.name, sourceDeviceId: source.deviceId }
						: {
								type: "human" as const,
								id: owner.id,
								name: userSource ? `${owner.username} · ${userSource.name}` : owner.username,
								...(userSource ? { sourceDeviceId: userSource.id } : {}),
							},
				createdAt: now,
				taskIds: tasks.map((t) => t.id),
				targetBotIds: targets,
				...(replyToMessageId ? { replyToMessageId } : {}),
				...(tasks.length === 1 ? { conversationId: tasks[0].conversationId } : {}),
				...(tasks.length ? { conversationIds: tasks.map((task) => task.conversationId!) } : {}),
			};
			const context = tasks.length
				? groupTaskContext(room, draft.bots, draft.messages, settings.groupContextBytes)
				: undefined;
			draft.tasks.push(...tasks);
			draft.messages.push(message);
			if (!source && !routerSource && !targets.length)
				queueRouterJob(
					draft,
					{
						accountId: owner.id,
						roomId: room.id,
						eventKey: `message:${message.id}`,
						trigger: { type: "human_message", messageId: message.id },
						text: content,
					},
					now,
				);
			draft.receipts.push({
				accountId: owner.id,
				roomId: room.id,
				key,
				fingerprint,
				messageId: message.id,
				createdAt: message.createdAt,
			});
			const oldMessages = draft.messages.filter((m) => m.roomId === room.id).slice(0, -getHistoryLimit());
			const removed = new Set(oldMessages.map((m) => m.id));
			draft.messages = draft.messages.filter((m) => !removed.has(m.id));
			trimRoomReceipts(draft, room.id);
			const oldTasks = new Set(
				draft.tasks
					.filter(
						(t) =>
							t.roomId === room.id &&
							isTerminal(t.status) &&
							!taskHasImmutableEvidence(t) &&
							!draft.workItems.some((w) => w.taskIds.includes(t.id)) &&
							!draft.conversations.some((c) => c.rootTaskId === t.id || c.id === t.conversationId),
					)
					.slice(0, -getHistoryLimit())
					.map((t) => t.id),
			);
			draft.tasks = draft.tasks.filter((t) => !oldTasks.has(t.id));
			trimConversationHistory(draft, room.id);
			trimClosedConversations(draft, room.id);
			const settlement = settleTaskDependencies(draft, settlementContext());
			return { message, tasks, duplicate: false, context, settlement };
		});
		if (!result.duplicate) {
			if (result.settlement) await publishSettlementEffects(result.settlement);
			for (const task of result.tasks) {
				if (task.status === "queued") await deliverTask(task, result.context);
			}
			if (result.message) {
				dispatchGroupWebhook(store, req.params.id as string, "message", result.message);
			}
		}
		const state = store.readView();
		res.json({
			...(conversationApi
				? {
						conversation: state.conversations.find((c) => c.id === result.tasks[0]?.conversationId),
						task: ((t) => (t ? publicTask(t) : undefined))(state.tasks.find((t) => t.id === result.tasks[0]?.id)),
					}
				: {}),
			message: result.message,
			tasks: result.tasks.map((task) =>
				publicTask(state.tasks.find((entry) => entry.id === task.id && entry.attemptId === task.attemptId) ?? task),
			),
		});
	};

	return { postRoomMessage };
}
