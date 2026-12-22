/**
 * Universal 子代理纯辅助函数（从 universal-session.ts 拆出）。
 *
 * 仅含类型转换、输出提取与等待/唤醒算法，不依赖任何引擎专属模块或字段。
 */
import { createLogger } from "../logger.js";
import type { UiTextBlock } from "../protocol.js";
import type { SettleWakeReason } from "../subagent-settle.js";
import { computeWaitCapMs, isSubagentTerminal, type SubagentSnapshot, type SubagentState } from "../subagents.js";
import type { UniversalConversation } from "./universal-types.js";

const sessionLog = createLogger("universal-subagent-helpers");

/** 提取子代理会话中所有助手文本输出并拼接 */
export function extractSubagentOutput(conv: UniversalConversation): string {
	const assistantMsgs = conv.messages.filter((m) => m.role === "assistant");
	const pieces: string[] = [];
	for (const m of assistantMsgs) {
		for (const b of m.content) {
			if (b.type === "text" && typeof (b as UiTextBlock).text === "string") {
				pieces.push((b as UiTextBlock).text);
			}
		}
	}
	return pieces.join("\n").trim();
}

/** 将子代理会话转换为对外快照 */
export function subagentToSnapshot(conv: UniversalConversation): SubagentSnapshot {
	const output = extractSubagentOutput(conv);
	const state: SubagentState =
		conv.subagentState ?? (conv.subagentStreaming ? "running" : conv.subagentCanceled ? "canceled" : "done");
	return {
		convId: conv.id,
		type: conv.subagentType ?? "general",
		title: conv.title,
		prompt: conv.subagentPrompt ?? "",
		state,
		streaming: Boolean(conv.subagentStreaming),
		error: conv.subagentError,
		canceled: conv.subagentCanceled,
		messageCount: conv.messages.length,
		model: conv.subagentModel,
		output,
		parentId: conv.subagentParentId,
		persisted: !conv.isEphemeral,
		handoffTo: conv.subagentHandoffTo ? [...conv.subagentHandoffTo] : undefined,
		handoffFrom: conv.subagentHandoffFrom ? [...conv.subagentHandoffFrom] : undefined,
	};
}

/** 通知所有子代理等待监听器重新检查状态 */
export function notifyWaitListeners(listeners: Set<() => void>): void {
	for (const listener of listeners) {
		try {
			listener();
		} catch (err) {
			sessionLog.warn("wait_listener_failed", { err: err instanceof Error ? err.message : String(err) });
		}
	}
}

/** 等待指定子代理集合全部结束（或超时）并返回快照 */
export function waitSubagentsImpl(
	conversations: Map<string, UniversalConversation>,
	listeners: Set<() => void>,
	timeoutSeconds?: number,
	runIds?: string[],
	callerId?: string,
): Promise<SubagentSnapshot[]> {
	const waitCapMs = computeWaitCapMs();
	const requestedMs =
		typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? Math.floor(timeoutSeconds * 1000) : waitCapMs;
	const effectiveTimeoutMs = Math.min(requestedMs, waitCapMs);

	const targetIds =
		runIds && runIds.length > 0
			? new Set(runIds)
			: new Set(
					Array.from(conversations.values())
						.filter((c) => c.isSubagent && (!callerId || c.subagentParentId === callerId))
						.map((c) => c.id),
				);

	const checkFinished = (): { finished: boolean; snapshots: SubagentSnapshot[] } => {
		const snapshots: SubagentSnapshot[] = [];
		let allDone = true;
		for (const id of targetIds) {
			const conv = conversations.get(id);
			if (!conv) continue;
			const snap = subagentToSnapshot(conv);
			snapshots.push(snap);
			if (!isSubagentTerminal(snap)) {
				allDone = false;
			}
		}
		return { finished: allDone, snapshots };
	};

	const initial = checkFinished();
	if (initial.finished) {
		return Promise.resolve(initial.snapshots);
	}

	return new Promise<SubagentSnapshot[]>((resolve) => {
		let timer: NodeJS.Timeout | null = null;

		const onUpdate = () => {
			const result = checkFinished();
			if (result.finished) {
				cleanup();
				resolve(result.snapshots);
			}
		};

		const cleanup = () => {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			listeners.delete(onUpdate);
		};

		timer = setTimeout(() => {
			cleanup();
			const result = checkFinished();
			resolve(result.snapshots);
		}, effectiveTimeoutMs);

		listeners.add(onUpdate);
	});
}

/**
 * 通用引擎没有逐运行的结算边沿，只能借用「子代理状态变化」监听：
 * 唤醒后由等待循环自己重新判定，语义与 pi 引擎一致。
 */
export function waitForSubagentChangeImpl(
	listeners: Set<() => void>,
	_ids: string[],
	opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<SettleWakeReason> {
	void _ids;
	if (opts.signal?.aborted) return Promise.resolve("aborted");
	if (opts.timeoutMs <= 0) return Promise.resolve("timeout");
	return new Promise<SettleWakeReason>((resolve) => {
		let done = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = (reason: SettleWakeReason): void => {
			if (done) return;
			done = true;
			if (timer) clearTimeout(timer);
			listeners.delete(onChange);
			opts.signal?.removeEventListener("abort", onAbort);
			resolve(reason);
		};
		const onChange = (): void => finish("changed");
		const onAbort = (): void => finish("aborted");
		timer = setTimeout(() => finish("timeout"), Math.max(1, Math.floor(opts.timeoutMs)));
		timer.unref?.();
		listeners.add(onChange);
		opts.signal?.addEventListener("abort", onAbort, { once: true });
	});
}
