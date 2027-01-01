import type { UiMessage } from "../types";
import { asText } from "./Message";
import { reviewFoldKind } from "../goal-review-fold";
import { isTurnBoundary } from "../quiet-fold";

// 消息聚类 / 流式渲染 key 同步 / 回合工作区拆分的纯逻辑，与 MessageList 的渲染状态无关。
// 拆出后 MessageList 只做 re-export，既有导入方（App / quiet-fold / 单测）无需改动。
export interface StreamKeyTracker {
	convKey: string;
	pending: { index: number; streamKey: string } | null;
	finalizedMap: Map<string, string>;
}

/**
 * 将已提交消息列表拆分为「历史前缀」与「末尾轮次孤岛」：
 * - 严格按真实用户轮次边界（排除协作信封与 customType）切分；
 * - 支持传入同一会话已锁定的 anchorUserId，避免用户发送新一轮消息时把上一轮已挂载回复从孤岛迁回前缀导致整棵 DOM remount。
 */
export function splitTailTurnMessages(
	liveMessages: UiMessage[],
	anchorUserId?: string | null,
): {
	prefixMessages: UiMessage[];
	tailCommittedMessages: UiMessage[];
	tailPrevUserTs: number | undefined;
	lastUserMessageId: string | null;
	anchorUserId: string | null;
} {
	let idx = -1;
	if (anchorUserId) {
		for (let i = liveMessages.length - 1; i >= 0; i--) {
			if (liveMessages[i].id === anchorUserId && isTurnBoundary(liveMessages[i])) {
				idx = i;
				break;
			}
		}
	}
	if (idx < 0) {
		for (let i = liveMessages.length - 1; i >= 0; i--) {
			if (isTurnBoundary(liveMessages[i])) {
				idx = i;
				break;
			}
		}
	}
	if (idx < 0) {
		return {
			prefixMessages: [],
			tailCommittedMessages: liveMessages,
			tailPrevUserTs: undefined,
			lastUserMessageId: null,
			anchorUserId: null,
		};
	}
	const userMsg = liveMessages[idx];
	return {
		prefixMessages: liveMessages.slice(0, idx + 1),
		tailCommittedMessages: liveMessages.slice(idx + 1),
		tailPrevUserTs: typeof userMsg.timestamp === "number" ? userMsg.timestamp : undefined,
		lastUserMessageId: userMsg.id,
		anchorUserId: userMsg.id,
	};
}

export function syncStreamRenderKeys(
	tracker: StreamKeyTracker,
	convKey: string,
	persistedMessages: readonly Pick<UiMessage, "id" | "role">[],
	streamingMessage: Pick<UiMessage, "id" | "role"> | null | undefined,
	onTransferred?: (fromStreamKey: string, toMessageId: string) => void,
): ReadonlyMap<string, string> {
	if (tracker.convKey !== convKey) {
		tracker.convKey = convKey;
		tracker.pending = null;
		tracker.finalizedMap.clear();
	}
	if (tracker.pending && streamingMessage?.id !== tracker.pending.streamKey) {
		const { index, streamKey } = tracker.pending;
		// 会话回滚或消息列表截断时，旧 pending 已失效，立即清理避免后续误绑
		if (persistedMessages.length < index) {
			tracker.pending = null;
		} else {
			for (let i = Math.max(0, index); i < persistedMessages.length; i++) {
				const candidate = persistedMessages[i];
				// 新一轮 user 消息先于助手回复到达：本次流式已中断，放弃映射（避免误绑到下一轮）
				if (candidate.role === "user") {
					tracker.pending = null;
					break;
				}
				if (candidate.role === "assistant" && !tracker.finalizedMap.has(candidate.id)) {
					tracker.finalizedMap.set(candidate.id, streamKey);
					onTransferred?.(streamKey, candidate.id);
					tracker.pending = null;
					break;
				}
			}
		}
		// 未找到候选（流式消息先消失、持久消息下一帧才进快照）时保留 pending：
		// 否则下一帧持久消息会拿到新 id 作为 key，导致整条消息卸载重挂、平滑输出与展开态全部丢失。
	}
	if (streamingMessage && tracker.pending?.streamKey !== streamingMessage.id) {
		tracker.pending = { index: persistedMessages.length, streamKey: streamingMessage.id };
	}
	return tracker.finalizedMap;
}

function hasMeaningfulText(m: UiMessage): boolean {
	if (!Array.isArray(m.content)) return false;
	return m.content.some((b) => {
		const t = asText(b);
		return t && t.text.trim().length > 0;
	});
}

export function isPureToolMessage(m: UiMessage): boolean {
	if (m.role && m.role !== "assistant") return false;
	if (m.customType) return false;
	if (!Array.isArray(m.content) || m.content.length === 0) return false;
	if (hasMeaningfulText(m)) return false;
	return m.content.some((b) => b.type === "toolCall" || b.type === "thinking");
}

function isAssistantFlowMessage(m: UiMessage): boolean {
	if (m.customType) return false;
	return m.role === "assistant" || !m.role;
}

export type MessageClusterItem =
	{ type: "single"; message: UiMessage } | { type: "tool_cluster"; id: string; messages: UiMessage[] };

export interface ClusterOptions {
	mergeTurns?: boolean;
}

export function clusterMessages(list: readonly UiMessage[], opts?: ClusterOptions): MessageClusterItem[] {
	const mergeTurns = !!opts?.mergeTurns;
	const out: MessageClusterItem[] = [];
	let currentCluster: { type: "tool_cluster"; id: string; messages: UiMessage[] } | null = null;

	for (let i = 0; i < list.length; i++) {
		const m = list[i];
		if (m.role === "system" || m.role === "toolResult") continue;
		const fold = reviewFoldKind(m);

		const isAssistantCandidate = isAssistantFlowMessage(m);
		const pureTool = isPureToolMessage(m);
		const isTrailingStreamCandidate =
			!pureTool && !!currentCluster && isAssistantCandidate && !fold && i === list.length - 1 && !hasMeaningfulText(m);

		const joinsCluster = fold ? false : mergeTurns ? isAssistantCandidate : pureTool || isTrailingStreamCandidate;

		if (joinsCluster) {
			if (!currentCluster) {
				currentCluster = { type: "tool_cluster", id: `cluster-${m.id}`, messages: [m] };
				out.push(currentCluster);
			} else {
				currentCluster.messages.push(m);
			}
		} else {
			currentCluster = null;
			out.push({ type: "single", message: m });
		}
	}
	return out;
}

/**
 * 在已落盘消息的聚类结果末尾增量追加单条流式消息，保持前面所有历史项及数组引用不变，
 * 结果与对 `[...persisted, trailing]` 全量执行 `clusterMessages` 严格等价。
 */
export function appendClusterMessage(
	base: readonly MessageClusterItem[],
	trailing: UiMessage,
	opts?: ClusterOptions,
): MessageClusterItem[] {
	const mergeTurns = !!opts?.mergeTurns;
	let out: MessageClusterItem[] | null = null;
	const ensureMutable = (): MessageClusterItem[] => {
		if (!out) out = base.slice();
		return out;
	};

	// 若 !mergeTurns 且原尾部簇末条是靠“列表末位”临时吸进簇的非纯工具消息，追加新消息后它不再处于末位，需还原为 single
	if (!mergeTurns && base.length > 0) {
		const lastItem = base[base.length - 1];
		if (lastItem.type === "tool_cluster" && lastItem.messages.length >= 2) {
			const tailMsg = lastItem.messages[lastItem.messages.length - 1];
			if (!isPureToolMessage(tailMsg)) {
				const arr = ensureMutable();
				arr[arr.length - 1] = {
					type: "tool_cluster",
					id: lastItem.id,
					messages: lastItem.messages.slice(0, -1),
				};
				arr.push({ type: "single", message: tailMsg });
			}
		}
	}

	if (trailing.role === "system" || trailing.role === "toolResult") {
		return out ?? (base as MessageClusterItem[]);
	}

	const currentList = out ?? base;
	const lastItem = currentList.length > 0 ? currentList[currentList.length - 1] : null;
	const currentCluster = lastItem && lastItem.type === "tool_cluster" ? lastItem : null;

	const fold = reviewFoldKind(trailing);
	const isAssistantCandidate = isAssistantFlowMessage(trailing);
	const pureTool = isPureToolMessage(trailing);
	const isTrailingStreamCandidate =
		!pureTool && !!currentCluster && isAssistantCandidate && !fold && !hasMeaningfulText(trailing);
	const joinsCluster = fold ? false : mergeTurns ? isAssistantCandidate : pureTool || isTrailingStreamCandidate;

	const arr = ensureMutable();
	if (joinsCluster) {
		if (!currentCluster) {
			arr.push({ type: "tool_cluster", id: `cluster-${trailing.id}`, messages: [trailing] });
		} else {
			arr[arr.length - 1] = {
				type: "tool_cluster",
				id: currentCluster.id,
				messages: [...currentCluster.messages, trailing],
			};
		}
	} else {
		arr.push({ type: "single", message: trailing });
	}
	return arr;
}

export function estimateClusterHeight(messages: readonly UiMessage[], merged = false): number {
	if (merged) return Math.max(48, Math.ceil(messages.length / 4) * 30);
	return Math.max(48, messages.length * 52);
}

/** 判断消息是否包含实质性的思考、工具调用、图片或非空文本（排除等待首字时的空占位消息） */
function hasSubstantiveContent(m: UiMessage): boolean {
	if (m.role !== "assistant") return true;
	const blocks = Array.isArray(m.content) ? m.content : [];
	for (const b of blocks) {
		const txt = asText(b);
		if (txt) {
			if (txt.text.trim().length > 0) return true;
			continue;
		}
		if (b && typeof b === "object") {
			if (b.type === "thinking") {
				const th = (b as { thinking?: unknown }).thinking;
				if (typeof th === "string" && th.trim().length > 0) return true;
				continue;
			}
			return true;
		}
	}
	return false;
}

function isHookToolCallBlock(b: unknown): boolean {
	return Boolean(
		b &&
		typeof b === "object" &&
		(b as { type?: unknown }).type === "toolCall" &&
		(b as { name?: unknown }).name === "hook",
	);
}

function isPureHookMessage(m: UiMessage): boolean {
	if (m.role !== "assistant" || m.errorMessage || m.stopReason === "aborted") return false;
	const blocks = Array.isArray(m.content) ? m.content : [];
	let hasHook = false;
	for (const b of blocks) {
		const txt = asText(b);
		if (txt) {
			if (txt.text.trim().length > 0) return false;
			continue;
		}
		if (isHookToolCallBlock(b)) {
			hasHook = true;
			continue;
		}
		return false;
	}
	return hasHook;
}

/**
 * 将一轮的连续助手消息拆分为“中间过程 (work)”与“最终回答 (fin)”。
 * 若末条实质消息的最后一个非空非 hook 块是 text，则将其拆分到最终回答，前置思考/工具调用及末尾 hook 留在 work 中。
 */
export function splitTurnWork(msgs: readonly UiMessage[]): {
	work: UiMessage[];
	fin: UiMessage | null;
	steps: number;
} {
	if (!msgs.length) return { work: [], fin: null, steps: 0 };
	// 末尾独立的纯 hook 消息（如回合收尾补扫出的 PreInvocation/PostInvocation）不得阻塞前置正文拆出
	let finIdx = msgs.length - 1;
	while (finIdx > 0 && isPureHookMessage(msgs[finIdx])) {
		finIdx--;
	}
	const last = msgs[finIdx];
	const trailingHookMsgs = msgs.slice(finIdx + 1).filter(hasSubstantiveContent);
	const blocks = Array.isArray(last.content) ? last.content : [];
	let lastNonEmpty = -1;
	for (let i = blocks.length - 1; i >= 0; i--) {
		const b = blocks[i];
		const txt = asText(b);
		if (txt) {
			if (txt.text.trim().length > 0) {
				lastNonEmpty = i;
				break;
			}
			continue;
		}
		if (isHookToolCallBlock(b)) continue;
		lastNonEmpty = i;
		break;
	}
	if (lastNonEmpty >= 0 && blocks[lastNonEmpty].type === "text") {
		const work = msgs.slice(0, finIdx).filter(hasSubstantiveContent);
		const trailingHooks = blocks.slice(lastNonEmpty + 1).filter(isHookToolCallBlock);
		const preBlocks = [...blocks.slice(0, lastNonEmpty), ...trailingHooks];
		if (preBlocks.length > 0) {
			const preMsg: UiMessage = {
				...last,
				id: `${last.id}:work`,
				content: preBlocks,
				errorMessage: undefined,
				stopReason: undefined,
			};
			if (hasSubstantiveContent(preMsg)) work.push(preMsg);
		}
		work.push(...trailingHookMsgs);
		const fin: UiMessage = { ...last, content: [blocks[lastNonEmpty]] };
		return { work, fin, steps: work.length };
	}
	// 若末条消息带有错误信息或中止标记但无结尾文本块，外露为最终气泡以便展示错误与重试按钮
	if (last.errorMessage || last.stopReason === "aborted") {
		const work = msgs.slice(0, finIdx).filter(hasSubstantiveContent);
		if (lastNonEmpty >= 0) {
			const preMsg: UiMessage = { ...last, id: `${last.id}:work`, errorMessage: undefined, stopReason: undefined };
			if (hasSubstantiveContent(preMsg)) work.push(preMsg);
		}
		work.push(...trailingHookMsgs);
		const fin: UiMessage = { ...last, content: [] };
		return { work, fin, steps: work.length };
	}
	const work = msgs.filter(hasSubstantiveContent);
	return { work, fin: null, steps: work.length };
}

export interface TurnDiffAnchor {
	userMessageId?: string;
	anchorUserMessageId?: string;
}

/**
 * 为已聚类的列表项建立「用户消息 ID → 该轮最后一项索引」映射。
 * 当列表是末尾流式孤岛（`tailClusteredItems`）时，其开头的附件与回复属于留在前缀末尾的
 * `initialActiveUserId`（即 `anchorUserId`），需传入以便该轮内容正确归属到 `anchorUserId`。
 */
export type TurnDiffItem =
	{ type: "single"; message: Pick<UiMessage, "id" | "role"> } | { type: Exclude<string, "single"> };

export function buildLastItemIndexByUser(
	items: readonly TurnDiffItem[],
	initialActiveUserId?: string | null,
): Map<string, number> {
	const lastIdxByUserMsgId = new Map<string, number>();
	let activeUserId: string | null = initialActiveUserId ?? null;
	for (let i = 0; i < items.length; i++) {
		const it = items[i];
		if (it.type === "single" && "message" in it && it.message.role === "user") {
			activeUserId = it.message.id;
			lastIdxByUserMsgId.set(activeUserId, i);
		} else if (activeUserId) {
			lastIdxByUserMsgId.set(activeUserId, i);
		}
	}
	return lastIdxByUserMsgId;
}

/**
 * 将 `turnDiffs` 分配给前缀列表（`turnDiffAfterItemIndex`）或末尾流式孤岛（`tailTurnDiffs`）。
 * 关键边界：`splitTailTurnMessages` 会把 `anchorUserId` 留在前缀末尾、把该轮附件与 AI 回复切入孤岛；
 * 只要孤岛有内容（`hasTailContent`），归属 `anchorUserId` 的 diff 必须归入 `tailTurnDiffs`，
 * 否则会被误插在用户文本气泡之后、同轮附件卡片与 AI 回复之前。
 */
export function partitionTurnDiffs<T extends TurnDiffAnchor>(
	diffs: readonly T[],
	prefixItems: readonly TurnDiffItem[],
	tailCommittedMessages: readonly Pick<UiMessage, "id" | "role">[],
	anchorUserId: string | null | undefined,
	isStreaming = false,
): { turnDiffAfterItemIndex: Map<number, T>; tailTurnDiffs: T[] } {
	const turnDiffAfterItemIndex = new Map<number, T>();
	const tailTurnDiffs: T[] = [];
	if (diffs.length === 0 || (prefixItems.length === 0 && tailCommittedMessages.length === 0)) {
		return { turnDiffAfterItemIndex, tailTurnDiffs };
	}
	const lastIdxByUserMsgId = buildLastItemIndexByUser(prefixItems);
	const tailUserIds = new Set<string>();
	for (const m of tailCommittedMessages) {
		if (m.role === "user") tailUserIds.add(m.id);
	}
	const hasTailContent = tailCommittedMessages.length > 0 || isStreaming;
	const belongsToTail = (id?: string) =>
		Boolean(id && (tailUserIds.has(id) || (hasTailContent && id === anchorUserId)));

	for (const d of diffs) {
		// 插话会让 anchorUserMessageId 指向后来的用户消息（可能落在孤岛内）；编辑重发/回滚删掉该锚点后，再回退到本轮原始 userMessageId
		if (belongsToTail(d.anchorUserMessageId)) {
			tailTurnDiffs.push(d);
			continue;
		}
		if (d.anchorUserMessageId && lastIdxByUserMsgId.has(d.anchorUserMessageId)) {
			turnDiffAfterItemIndex.set(lastIdxByUserMsgId.get(d.anchorUserMessageId)!, d);
			continue;
		}
		if (belongsToTail(d.userMessageId)) {
			tailTurnDiffs.push(d);
			continue;
		}
		if (d.userMessageId && lastIdxByUserMsgId.has(d.userMessageId)) {
			turnDiffAfterItemIndex.set(lastIdxByUserMsgId.get(d.userMessageId)!, d);
		} else {
			tailTurnDiffs.push(d);
		}
	}
	return { turnDiffAfterItemIndex, tailTurnDiffs };
}

/**
 * 为孤岛内 `tailTurnDiffs` 计算各自应挂载在 `tailClusteredItems` 中的目标索引。
 */
export function indexTurnDiffsAfterItems<T extends TurnDiffAnchor>(
	diffs: readonly T[],
	items: readonly TurnDiffItem[],
	initialActiveUserId?: string | null,
): Map<number, T> {
	const map = new Map<number, T>();
	if (diffs.length === 0 || items.length === 0) return map;
	const lastIdxByUserMsgId = buildLastItemIndexByUser(items, initialActiveUserId);
	for (const d of diffs) {
		const anchorId =
			d.anchorUserMessageId && lastIdxByUserMsgId.has(d.anchorUserMessageId) ? d.anchorUserMessageId : d.userMessageId;
		if (anchorId && lastIdxByUserMsgId.has(anchorId)) {
			map.set(lastIdxByUserMsgId.get(anchorId)!, d);
		}
	}
	return map;
}
