import type { ServerMessage, UiState } from "./protocol.js";
import { SnapshotEmitter } from "./domains/session-core/index.js";

interface ViewerEntry<TState extends UiState> {
	/** 会话快照版本号：每次 notify 递增并使旧共享快照缓存失效 */
	epoch: number;
	cachedEpoch: number;
	cachedState: TState | null;
	pushers: Set<() => void>;
}

export interface SubscribeViewerOptions<TState extends UiState> {
	conversationId: string;
	isAlive: () => boolean;
	buildSnapshot: () => TState;
	send: (message: ServerMessage) => void;
	debounceMs?: number;
}

/**
 * 多 viewer 会话快照共享调度器：
 * - 同一会话同一 epoch 内，多个并发订阅者共享一次基础快照构建结果（snapshotForConversation 仅调用 1 次）；
 * - 保留每个 viewer 独立的 SnapshotEmitter、60ms 防抖定时器、sessionId 变更 forceFull 判定与退订清理；
 * - 不修改基础快照中的只读字段（readOnly / viewSeq / origin 由外层 ws-connection.ts decorateRoomFrame 发送时按连接注入）。
 */
export class ConversationViewerHub<TConv extends object, TState extends UiState = UiState> {
	private entries = new Map<TConv, ViewerEntry<TState>>();

	has(conv: TConv): boolean {
		const entry = this.entries.get(conv);
		return Boolean(entry && entry.pushers.size > 0);
	}

	/** 仅使基础快照缓存失效而不触发推送（用于 draft_update 等静默变更） */
	invalidate(conv: TConv): void {
		const entry = this.entries.get(conv);
		if (!entry) return;
		entry.epoch++;
		entry.cachedState = null;
	}

	/** 标记会话状态已变更：递增 epoch、清空基础快照缓存并触发所有订阅者防抖推送 */
	notify(conv: TConv): void {
		const entry = this.entries.get(conv);
		if (!entry) return;
		entry.epoch++;
		entry.cachedState = null;
		for (const push of entry.pushers) push();
	}

	/** 通知全部已订阅会话（用于全局设置/模型/设备等状态广播） */
	notifyAll(): void {
		for (const conv of this.entries.keys()) {
			this.notify(conv);
		}
	}

	/** 移除会话条目并释放缓存 */
	delete(conv: TConv): void {
		const entry = this.entries.get(conv);
		if (entry) {
			entry.epoch++;
			entry.cachedState = null;
		}
		this.entries.delete(conv);
	}

	/** 清理所有会话条目与缓存（用于 ClientSession.dispose） */
	clear(): void {
		for (const entry of this.entries.values()) {
			entry.epoch++;
			entry.cachedState = null;
		}
		this.entries.clear();
	}

	subscribe(conv: TConv, opts: SubscribeViewerOptions<TState>): () => void {
		let entry = this.entries.get(conv);
		if (!entry) {
			entry = { epoch: 0, cachedEpoch: -1, cachedState: null, pushers: new Set() };
			this.entries.set(conv, entry);
		}
		const debounceMs = opts.debounceMs ?? 60;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let closed = false;
		const emitter = new SnapshotEmitter();
		let lastSessionId: string | undefined;

		const getSharedSnapshot = (): TState => {
			if (entry.cachedState !== null && entry.cachedEpoch === entry.epoch) {
				return entry.cachedState;
			}
			const built = opts.buildSnapshot();
			entry.cachedState = built;
			entry.cachedEpoch = entry.epoch;
			return built;
		};

		const pushNow = () => {
			timer = undefined;
			if (closed || !opts.isAlive()) return;
			const state = getSharedSnapshot();
			const { messages, ...light } = state;
			// 同会话切换底层 sessionId 时强制走全量快照，避免增量拼接到旧会话历史
			const sessionChanged = lastSessionId !== undefined && state.sessionId !== lastSessionId;
			lastSessionId = state.sessionId;
			opts.send(
				emitter.buildFrame({
					conversationId: opts.conversationId,
					rev: state.rev,
					messages,
					forceFull: sessionChanged,
					buildLightState: () => light,
				}),
			);
		};

		const push = () => {
			if (!timer && !closed) timer = setTimeout(pushNow, debounceMs);
		};

		entry.pushers.add(push);
		pushNow();

		return () => {
			closed = true;
			if (timer) clearTimeout(timer);
			entry.pushers.delete(push);
			if (!entry.pushers.size) {
				entry.cachedState = null;
				if (this.entries.get(conv) === entry) {
					this.entries.delete(conv);
				}
			}
		};
	}
}
