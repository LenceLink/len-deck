/** 乐观队列的纯函数对账层：把权威快照与本地乐观墓碑/回显对齐（无副作用、无 store 依赖）。 */
import type { PromptAttachment, UiMessage, UiState } from "./types";
import { formatQueuedPromptDisplay } from "../../shared/text-quote.js";
import { removeQueuedByIndexOrText } from "../../shared/queue-utils.js";
import {
	buildEchoAttachmentMessages,
	buildEchoMessages,
	countMatchingInQueue,
	countMatchingUserMessages,
	echoesOf,
	echoExpired,
	isSameQueuedPrompt,
	matchesEchoIdSet,
	normalizeQueuedPromptKey,
} from "./optimistic-queue-core";
import {
	OPTIMISTIC_ADD_TTL_MS,
	OPTIMISTIC_ECHO_ATTACHMENT_WAIT_MS,
	OPTIMISTIC_ECHO_QUEUED_TTL_MS,
	OPTIMISTIC_REMOVE_TTL_MS,
	isEchoMessageId,
	type OptimisticQueueTracker,
	type PendingPromptEcho,
	type PendingQueueAdd,
	type PendingQueueRemove,
} from "./optimistic-queue-types";

/**
 * WS 断连时标记所有仍在途（尚未获得服务端快照/入队回执确认）的乐观发送项与排队项。
 * 重连后一旦拿到最新权威状态快照，仍未出现在服务端消息/队列中的在途项会被立即回收并提示用户，
 * 不再假装 Working 直到 TTL 静默消失。
 */
export function markOptimisticQueueDisconnected(
	tracker: OptimisticQueueTracker,
	now = Date.now(),
): OptimisticQueueTracker {
	let changed = false;
	const nextAdds = tracker.adds.map((add) => {
		// 压缩期已拿到服务端 `prompt_queued` 回执的排队项已在服务端队列中，断连重连不应误判丢包。
		if (add.queuedAt !== undefined || add.disconnectedAt !== undefined) return add;
		changed = true;
		return { ...add, disconnectedAt: now };
	});
	const nextEchoes = echoesOf(tracker).map((echo) => {
		// 压缩期已拿到服务端 `prompt_queued` 回执的消息已在服务端排队，断连重连不应误判丢包。
		if (echo.queuedAt !== undefined || echo.disconnectedAt !== undefined) return echo;
		changed = true;
		return { ...echo, disconnectedAt: now };
	});
	if (!changed) return tracker;
	return { ...tracker, adds: nextAdds, echoes: nextEchoes };
}

function addExpired(add: PendingQueueAdd, now: number): boolean {
	if (add.queuedAt !== undefined) return now - add.queuedAt >= OPTIMISTIC_ECHO_QUEUED_TTL_MS;
	return now - add.createdAt >= OPTIMISTIC_ADD_TTL_MS;
}

export function reconcileOptimisticQueue(
	tracker: OptimisticQueueTracker,
	incomingState: UiState,
	now = Date.now(),
): { tracker: OptimisticQueueTracker; state: UiState; droppedDisconnectedAdds: PendingQueueAdd[] } {
	if (tracker.adds.length === 0 && tracker.removes.length === 0) {
		return { tracker, state: incomingState, droppedDisconnectedAdds: [] };
	}

	const convId = incomingState.conversationId;
	if (!incomingState.isStreaming) {
		const droppedDisconnectedAdds: PendingQueueAdd[] = [];
		const keptAdds: PendingQueueAdd[] = [];
		for (const a of tracker.adds) {
			if (a.conversationId !== convId) {
				// 跨会话带 disconnectedAt 的项保留到切回目标会话再核对，不按 TTL 静默吞掉
				if (a.disconnectedAt !== undefined || !addExpired(a, now)) keptAdds.push(a);
				continue;
			}
			// 服务端处于 completionPending（如 promptInFlight / drainDeliveries 窗口）时暂不误判丢包
			if (a.disconnectedAt !== undefined && incomingState.completionPending) {
				keptAdds.push(a);
				continue;
			}
			// 断连前发出的排队请求在重连后的非流式快照中未落盘：标记为断连丢失以通知用户。
			if (
				a.disconnectedAt !== undefined &&
				countMatchingUserMessages(incomingState.messages, a.rawText) <= a.baselineUserMsgMatches
			) {
				droppedDisconnectedAdds.push(a);
			}
		}
		const keptRemoves = tracker.removes.filter(
			(r) => r.conversationId !== convId && now - r.createdAt < OPTIMISTIC_REMOVE_TTL_MS,
		);
		if (
			keptAdds.length === tracker.adds.length &&
			keptRemoves.length === tracker.removes.length &&
			droppedDisconnectedAdds.length === 0
		) {
			return { tracker, state: incomingState, droppedDisconnectedAdds };
		}
		return {
			tracker: { ...tracker, adds: keptAdds, removes: keptRemoves },
			state: incomingState,
			droppedDisconnectedAdds,
		};
	}

	let steering = [...incomingState.queue.steering];
	let followUp = [...incomingState.queue.followUp];
	const hasEntries = Boolean(incomingState.queue.entries);
	let steeringEntries = incomingState.queue.entries ? [...incomingState.queue.entries.steering] : null;
	let followUpEntries = incomingState.queue.entries ? [...incomingState.queue.entries.followUp] : null;
	let queueMutated = false;

	const removeEntryAt = <T extends { text: string; attachments?: PromptAttachment[] }>(
		entries: T[],
		text: string,
		index?: number,
	): T[] => {
		if (typeof index === "number" && index >= 0 && index < entries.length) {
			const candidate = entries[index];
			if (
				candidate &&
				(isSameQueuedPrompt(candidate.text, text) ||
					isSameQueuedPrompt(formatQueuedPromptDisplay(candidate.text, candidate.attachments), text))
			) {
				return [...entries.slice(0, index), ...entries.slice(index + 1)];
			}
		}
		const matchIdx = entries.findIndex(
			(item) =>
				isSameQueuedPrompt(item.text, text) ||
				isSameQueuedPrompt(formatQueuedPromptDisplay(item.text, item.attachments), text),
		);
		if (matchIdx < 0) return entries;
		return [...entries.slice(0, matchIdx), ...entries.slice(matchIdx + 1)];
	};

	const nextRemoves: PendingQueueRemove[] = [];
	for (const rem of tracker.removes) {
		if (now - rem.createdAt >= OPTIMISTIC_REMOVE_TTL_MS) continue;
		if (rem.conversationId !== convId) {
			nextRemoves.push(rem);
			continue;
		}
		const targetList = rem.kind === "steer" ? steering : followUp;
		const serverMatches = countMatchingInQueue(targetList, rem.text);
		if (serverMatches > rem.expectedRemainingMatches) {
			let stripped = removeQueuedByIndexOrText(targetList, rem.text, rem.index);
			if (stripped.length === targetList.length) {
				const fallbackIdx = targetList.findIndex((item) => isSameQueuedPrompt(item, rem.text));
				if (fallbackIdx >= 0) {
					stripped = [...targetList.slice(0, fallbackIdx), ...targetList.slice(fallbackIdx + 1)];
				}
			}
			if (rem.kind === "steer") {
				steering = stripped;
				if (steeringEntries) steeringEntries = removeEntryAt(steeringEntries, rem.text, rem.index);
			} else {
				followUp = stripped;
				if (followUpEntries) followUpEntries = removeEntryAt(followUpEntries, rem.text, rem.index);
			}
			queueMutated = true;
			nextRemoves.push(rem);
		}
	}

	const nextAdds: PendingQueueAdd[] = [];
	const droppedDisconnectedAdds: PendingQueueAdd[] = [];
	const claimedServerExtras = new Map<string, number>();

	for (const add of tracker.adds) {
		if (add.conversationId !== convId) {
			if (add.disconnectedAt !== undefined || !addExpired(add, now)) nextAdds.push(add);
			continue;
		}
		if (addExpired(add, now)) continue;
		const targetList = add.kind === "steer" ? steering : followUp;
		const key = `${add.kind}:${normalizeQueuedPromptKey(add.formattedText)}`;
		const claimed = claimedServerExtras.get(key) ?? 0;

		const serverQueueMatches = countMatchingInQueue(targetList, add.formattedText);
		const serverUserMsgMatches = countMatchingUserMessages(incomingState.messages, add.rawText);

		const confirmedInQueue = serverQueueMatches > add.baselineQueueMatches + claimed;
		const confirmedInMessages = serverUserMsgMatches > add.baselineUserMsgMatches;

		if (confirmedInQueue) {
			claimedServerExtras.set(key, claimed + 1);
			continue;
		}
		if (confirmedInMessages) {
			continue;
		}
		if (add.disconnectedAt !== undefined) {
			droppedDisconnectedAdds.push(add);
			continue;
		}

		const optEntry = {
			id: add.id,
			text: add.formattedText,
			...(add.attachments ? { attachments: add.attachments } : {}),
		};
		if (add.kind === "steer") {
			steering.push(add.formattedText);
			steeringEntries?.push(optEntry);
		} else {
			followUp.push(add.formattedText);
			followUpEntries?.push(optEntry);
		}
		claimedServerExtras.set(key, claimed + 1);
		queueMutated = true;
		nextAdds.push(add);
	}

	const nextTracker =
		nextAdds.length === tracker.adds.length && nextRemoves.length === tracker.removes.length
			? tracker
			: { ...tracker, adds: nextAdds, removes: nextRemoves };

	if (!queueMutated) {
		return { tracker: nextTracker, state: incomingState, droppedDisconnectedAdds };
	}

	return {
		tracker: nextTracker,
		state: {
			...incomingState,
			queue: {
				steering,
				followUp,
				...(hasEntries && steeringEntries && followUpEntries
					? { entries: { steering: steeringEntries, followUp: followUpEntries } }
					: {}),
			},
		},
		droppedDisconnectedAdds,
	};
}

export function rollbackUnconfirmedOptimisticAdds(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	if (!state) return { tracker, state };
	const convId = state.conversationId;
	const toRollback = tracker.adds.filter((a) => a.conversationId === convId);
	const echoesToRollback = echoesOf(tracker).filter((e) => e.conversationId === convId);
	if (toRollback.length === 0 && echoesToRollback.length === 0) return { tracker, state };

	let steering = [...state.queue.steering];
	let followUp = [...state.queue.followUp];
	const hasEntries = Boolean(state.queue.entries);
	let steeringEntries = state.queue.entries ? [...state.queue.entries.steering] : null;
	let followUpEntries = state.queue.entries ? [...state.queue.entries.followUp] : null;
	const stripOneEntry = <T extends { text: string; attachments?: PromptAttachment[] }>(
		entries: T[],
		formattedText: string,
	): T[] => {
		const idx = entries.findIndex(
			(e) =>
				isSameQueuedPrompt(e.text, formattedText) ||
				isSameQueuedPrompt(formatQueuedPromptDisplay(e.text, e.attachments), formattedText),
		);
		if (idx < 0) return entries;
		return [...entries.slice(0, idx), ...entries.slice(idx + 1)];
	};
	for (const item of toRollback) {
		if (item.kind === "steer") {
			steering = removeQueuedByIndexOrText(steering, item.formattedText);
			if (steeringEntries) steeringEntries = stripOneEntry(steeringEntries, item.formattedText);
		} else {
			followUp = removeQueuedByIndexOrText(followUp, item.formattedText);
			if (followUpEntries) followUpEntries = stripOneEntry(followUpEntries, item.formattedText);
		}
	}

	const echoIds = new Set(echoesToRollback.map((e) => e.messageId));
	const nextMessages =
		echoIds.size > 0 ? state.messages.filter((m) => !matchesEchoIdSet(m.id, echoIds)) : state.messages;

	return {
		tracker: {
			adds: tracker.adds.filter((a) => a.conversationId !== convId),
			removes: tracker.removes,
			echoes: echoesOf(tracker).filter((e) => e.conversationId !== convId),
		},
		state: {
			...state,
			queue: {
				steering,
				followUp,
				...(hasEntries && steeringEntries && followUpEntries
					? { entries: { steering: steeringEntries, followUp: followUpEntries } }
					: {}),
			},
			messages: nextMessages,
		},
	};
}

/**
 * 服务端明确拒绝一条交互式 prompt（`prompt_rejected`）时，按 clientTurnId 精确收回对应的
 * 乐观回显与排队项。只影响命中条目：旧服务端不发回执、或回执与本地追踪对不上时原样返回。
 */
export function rejectOptimisticPrompt(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: { conversationId?: string; clientTurnId: string; text?: string },
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	if (!state) return { tracker, state };
	const targetId = opts.clientTurnId;
	const convId = opts.conversationId;
	const targetText = (opts.text ?? "").trim();
	const echoes = echoesOf(tracker);
	const echo =
		echoes.find((e) => e.clientTurnId === targetId) ??
		(convId ? echoes.find((e) => e.conversationId === convId && e.rawText === targetText) : undefined);
	const add =
		tracker.adds.find((a) => a.clientTurnId === targetId) ??
		(convId
			? tracker.adds.find((a) => a.conversationId === convId && isSameQueuedPrompt(a.formattedText, targetText))
			: undefined);
	if (!echo && !add) return { tracker, state };

	const echoIds = new Set<string>(echo ? [echo.messageId] : []);
	const sameConv = (echo?.conversationId ?? add?.conversationId) === state.conversationId;
	let nextState = state;
	if (sameConv) {
		let steering = [...state.queue.steering];
		let followUp = [...state.queue.followUp];
		let steeringEntries = state.queue.entries ? [...state.queue.entries.steering] : null;
		let followUpEntries = state.queue.entries ? [...state.queue.entries.followUp] : null;
		if (add) {
			const stripEntry = <T extends { id?: string; text: string }>(entries: T[]): T[] => {
				const byId = add.id ? entries.findIndex((e) => e.id === add.id) : -1;
				const idx = byId >= 0 ? byId : entries.findIndex((e) => isSameQueuedPrompt(e.text, add.formattedText));
				if (idx < 0) return entries;
				return [...entries.slice(0, idx), ...entries.slice(idx + 1)];
			};
			if (add.kind === "steer") {
				steering = removeQueuedByIndexOrText(steering, add.formattedText);
				if (steeringEntries) steeringEntries = stripEntry(steeringEntries);
			} else {
				followUp = removeQueuedByIndexOrText(followUp, add.formattedText);
				if (followUpEntries) followUpEntries = stripEntry(followUpEntries);
			}
		}
		const messages = echoIds.size > 0 ? state.messages.filter((m) => !matchesEchoIdSet(m.id, echoIds)) : state.messages;
		nextState = {
			...state,
			queue: {
				steering,
				followUp,
				...(state.queue.entries && steeringEntries && followUpEntries
					? { entries: { steering: steeringEntries, followUp: followUpEntries } }
					: {}),
			},
			messages,
		};
	}

	return {
		tracker: {
			adds: add ? tracker.adds.filter((a) => a !== add) : tracker.adds,
			removes: tracker.removes,
			echoes: echo ? echoes.filter((e) => e !== echo) : echoes,
		},
		state: nextState,
	};
}

export function reconcileOptimisticPromptEchoes(
	tracker: OptimisticQueueTracker,
	incomingState: UiState,
	now = Date.now(),
): { tracker: OptimisticQueueTracker; state: UiState; droppedDisconnected: PendingPromptEcho[] } {
	if (echoesOf(tracker).length === 0) return { tracker, state: incomingState, droppedDisconnected: [] };

	const convId = incomingState.conversationId;
	const keptEchoes: PendingPromptEcho[] = [];
	const droppedDisconnected: PendingPromptEcho[] = [];
	const stripIds = new Set<string>();
	const appendEchoes: UiMessage[] = [];
	const pendingAttachmentBridges: Array<{ anchorMsgId: string; cards: UiMessage[] }> = [];

	// 先过滤出不含回显的真实消息视图，用于精确核对 user 与附件卡片落账状态
	const realMessages = incomingState.messages.filter((m) => !isEchoMessageId(m.id));

	// 带 clientTurnId 时按 ID 与附件序号精确对账：若真实 user 已落账但同批附件未齐，
	// 仅保留尚未落账的那几张附件卡片紧跟真实 user（及其已落账附件）之后，零猜测、零闪跳。
	const tryBridgeByTurnId = (echo: PendingPromptEcho): "bridged" | "landed" | "unmatched" => {
		if (!echo.clientTurnId) return "unmatched";
		const userIdx = realMessages.findIndex((m) => m.role === "user" && m.clientTurnId === echo.clientTurnId);
		if (userIdx < 0) return "unmatched";

		const expectedCards = buildEchoAttachmentMessages(echo, echo.displayTimestamp ?? echo.createdAt);
		if (expectedCards.length === 0 || now - echo.createdAt >= OPTIMISTIC_ECHO_ATTACHMENT_WAIT_MS) {
			return "landed";
		}

		const landedIndexes = new Set<number>();
		let anchorIdx = userIdx;
		for (let i = userIdx + 1; i < realMessages.length; i++) {
			const m = realMessages[i]!;
			if (m.role === "assistant") return "landed";
			if (m.role === "custom" && m.clientTurnId === echo.clientTurnId) {
				if (typeof m.clientAttachmentIndex === "number") landedIndexes.add(m.clientAttachmentIndex);
				anchorIdx = i;
			}
		}

		const missingCards = expectedCards.filter((card, idx) => !landedIndexes.has(card.clientAttachmentIndex ?? idx));
		if (missingCards.length === 0) return "landed";

		stripIds.add(echo.messageId);
		pendingAttachmentBridges.push({
			anchorMsgId: realMessages[anchorIdx]!.id,
			cards: missingCards,
		});
		keptEchoes.push(echo);
		return "bridged";
	};

	for (const echo of echoesOf(tracker)) {
		if (echo.conversationId !== convId) {
			// 跨会话带 disconnectedAt 的项保留到切回该会话再核对，避免在其他会话刷新时按 TTL 静默丢失
			if (echo.disconnectedAt !== undefined || !echoExpired(echo, now)) {
				keptEchoes.push(echo);
			}
			continue;
		}
		if (echoExpired(echo, now)) {
			stripIds.add(echo.messageId);
			continue;
		}

		const byId = tryBridgeByTurnId(echo);
		if (byId === "bridged") continue;
		if (byId === "landed") {
			stripIds.add(echo.messageId);
			continue;
		}

		// 兼容旧服务端/无 clientTurnId 场景：流式启动直接剥离防幽灵，空闲态按文本基线计数对账
		if (incomingState.isStreaming) {
			stripIds.add(echo.messageId);
			continue;
		}
		const serverMatches = countMatchingUserMessages(realMessages, echo.rawText);
		if (serverMatches > echo.baselineUserMsgMatches) {
			stripIds.add(echo.messageId);
			continue;
		}
		// 发送期间 WS 断连，重连后服务端权威快照中既未落盘也未在流式/受理执行：
		// 说明该消息帧未送达服务端，立即剥离乐观气泡并上报，不再假装 Working 直到 TTL 消失。
		// 若服务端处于 completionPending（如 promptInFlight 正在读附件/预压缩），说明服务端正在受理，暂保留等待落账。
		if (echo.disconnectedAt !== undefined && !incomingState.completionPending) {
			stripIds.add(echo.messageId);
			droppedDisconnected.push(echo);
			continue;
		}
		keptEchoes.push(echo);
		if (!incomingState.messages.some((m) => m.id === echo.messageId)) {
			appendEchoes.push(...buildEchoMessages(echo, echo.displayTimestamp ?? echo.createdAt));
		}
	}

	const nextTracker =
		keptEchoes.length === echoesOf(tracker).length
			? tracker
			: { adds: tracker.adds, removes: tracker.removes, echoes: keptEchoes };
	if (stripIds.size === 0 && appendEchoes.length === 0 && pendingAttachmentBridges.length === 0) {
		return { tracker: nextTracker, state: incomingState, droppedDisconnected };
	}

	let messages =
		stripIds.size > 0
			? incomingState.messages.filter((m) => !matchesEchoIdSet(m.id, stripIds))
			: [...incomingState.messages];

	for (const bridge of pendingAttachmentBridges) {
		const anchorIdx = messages.findIndex((m) => m.id === bridge.anchorMsgId);
		if (anchorIdx >= 0) {
			messages = [...messages.slice(0, anchorIdx + 1), ...bridge.cards, ...messages.slice(anchorIdx + 1)];
		} else {
			messages = [...messages, ...bridge.cards];
		}
	}

	if (appendEchoes.length > 0) {
		messages = [...messages, ...appendEchoes];
	}

	return {
		tracker: nextTracker,
		state: { ...incomingState, messages },
		droppedDisconnected,
	};
}
