import { useSyncExternalStore } from "react";

export interface ConversationOrderTarget {
	id?: string;
	sessionId?: string | null;
	sessionFile?: string | null;
	path?: string;
	parentId?: string;
	modified?: number;
	createdAt?: number;
	/** 后台/外部新拉起的活跃运行会话：初始化后首次出现时优先排在非置顶列表顶部，避免掉到历史最底下 */
	preferTop?: boolean;
}

/** 左栏最终展示排序键（promoted/key 来自 conversationOrder，其余来自条目本身与运行态） */
export interface ConversationOrderSortKey {
	promoted: number;
	key: number;
	running: boolean;
	preferTop: boolean;
	createdAt: number;
	modified: number;
}

/**
 * 是否启用「本页面发送消息置顶（promoted）」排序优先级。
 * 当前按用户要求关闭，避免旧会话因发过消息长期压住更新时间更近的会话；
 * 保留 promote/rank 内部记录，后续如需恢复只需改为 true。
 */
export const PROMOTED_SORT_ENABLED = false;

/**
 * 左栏最终展示顺序单源（项目内运行中对话与历史会话共用）：
 * 1. 运行中置顶（避免后台/子代理新拉起的运行会话被已发送但空闲的会话压住）
 * 2. 运行中按创建时间倒序（缺省用修改时间）；非运行项在线外部会话 preferTop 优先，其余按修改时间倒序
 * 3. 首次出现顺序 key 兜底，保证稳定
 * （promoted 发送置顶目前由 PROMOTED_SORT_ENABLED 关闭）
 */
export function compareConversationOrderKeys(a: ConversationOrderSortKey, b: ConversationOrderSortKey): number {
	if (a.running !== b.running) return Number(b.running) - Number(a.running);
	if (PROMOTED_SORT_ENABLED && a.promoted !== b.promoted) return b.promoted - a.promoted;
	if (a.running) {
		const aTime = a.createdAt || a.modified;
		const bTime = b.createdAt || b.modified;
		if (aTime !== bTime) return bTime - aTime;
	} else {
		if (a.preferTop !== b.preferTop) return Number(b.preferTop) - Number(a.preferTop);
		if (a.modified !== b.modified) return b.modified - a.modified;
	}
	return a.key - b.key;
}

interface Position {
	key: number;
	modified: number;
	promoted: number;
	sessionId?: string;
	parent?: Position;
	/** 初始化后因未带 preferTop 而被追加到末尾的新条目，后续转为 preferTop 时允许一次性抬升到顶部 */
	appendedAfterInit?: boolean;
}

const normalize = (value: string) => value.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

export const conversationOrderScope = (engine = "pi", cwd: string) => JSON.stringify([engine, normalize(cwd)]);

export class ConversationOrder {
	private positions = new Map<string, Position>();
	private initialized = new Set<string>();
	private bottom = new Map<string, number>();
	private top = new Map<string, number>();
	private nextKey = 0;
	private version = 0;
	private listeners = new Set<() => void>();
	private submittedEvents = new Set<string>();

	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	getSnapshot = () => this.version;

	private aliases(scope: string, target: ConversationOrderTarget): string[] {
		return [
			target.sessionId ? `session:${normalize(target.sessionId)}` : "",
			target.sessionFile || target.path ? `file:${normalize(target.sessionFile || target.path!)}` : "",
			target.id ? `conversation:${target.id}` : "",
		]
			.filter(Boolean)
			.map((key) => `${scope}:${key}`);
	}

	private remember(scope: string, target: ConversationOrderTarget): Position {
		const aliases = this.aliases(scope, target);
		const candidates = aliases.flatMap((key) => this.positions.get(key) ?? []);
		const sessionId = target.sessionId
			? normalize(target.sessionId)
			: candidates.find((entry) => entry.sessionId)?.sessionId;
		const known = [
			...new Set(candidates.filter((entry) => !sessionId || !entry.sessionId || entry.sessionId === sessionId)),
		].sort((a, b) => a.key - b.key);
		const isInit = this.initialized.has(scope);
		// 初始化后新发现的离线磁盘历史会话（无运行时 id）保留其真实 modified，避免被压到列表最底部；
		// 尚未发消息的新建运行时对话（带 id 且无 preferTop）仍追加到末尾，直到用户主动发送消息。
		const modified = isInit
			? target.preferTop
				? Math.max((this.top.get(scope) ?? 0) + 1, target.modified ?? Date.now())
				: !target.id && target.modified != null
					? target.modified
					: (this.bottom.get(scope) ?? 0) - 1
			: (target.modified ?? Date.now());
		const position: Position = known[0] ?? {
			key: this.nextKey++,
			modified,
			promoted: 0,
			...(isInit && !target.preferTop ? { appendedAfterInit: true } : {}),
		};
		if (target.preferTop && position.appendedAfterInit) {
			position.modified = Math.max((this.top.get(scope) ?? 0) + 1, target.modified ?? Date.now());
			delete position.appendedAfterInit;
		}
		if (sessionId) position.sessionId = sessionId;
		if (!this.initialized.has(scope) && target.modified != null) position.modified = target.modified;
		this.bottom.set(scope, Math.min(this.bottom.get(scope) ?? position.modified, position.modified));
		this.top.set(scope, Math.max(this.top.get(scope) ?? position.modified, position.modified));
		for (const duplicate of known.slice(1)) {
			position.promoted = Math.max(position.promoted, duplicate.promoted);
			for (const [key, entry] of this.positions) {
				if (entry === duplicate) this.positions.set(key, position);
				if (entry.parent === duplicate) entry.parent = position;
			}
		}
		for (const key of aliases) this.positions.set(key, position);
		if (target.parentId) {
			position.parent = this.positions.get(`${scope}:conversation:${target.parentId}`);
		} else if (target.id) {
			delete position.parent;
		}
		this.promoteAncestors(position);
		return position;
	}

	private promoteAncestors(position: Position) {
		const visited = new Set<Position>();
		for (let parent = position.parent; parent && !visited.has(parent); parent = parent.parent) {
			visited.add(parent);
			parent.promoted = Math.max(parent.promoted, position.promoted);
		}
	}

	observe(scope: string, targets: readonly ConversationOrderTarget[], complete = true) {
		for (const target of targets) this.remember(scope, target);
		if (complete && targets.length > 0) this.initialized.add(scope);
	}

	sort<T>(scope: string, items: readonly T[], targetOf: (item: T) => ConversationOrderTarget, initialize = true): T[] {
		const entries = items.map((item) => ({ item, target: targetOf(item) }));
		this.observe(
			scope,
			entries.map((entry) => entry.target),
			initialize,
		);
		const ranked = entries.map(({ item, target }) => ({ item, position: this.remember(scope, target) }));
		ranked.sort(
			(a, b) =>
				(PROMOTED_SORT_ENABLED ? b.position.promoted - a.position.promoted : 0) ||
				b.position.modified - a.position.modified ||
				a.position.key - b.position.key,
		);
		return ranked.map(({ item }) => item);
	}

	key(scope: string, target: ConversationOrderTarget): number {
		return this.remember(scope, target).key;
	}

	/** 读取条目的稳定顺序键与发送置顶标记（供最终展示比较器使用） */
	rank(scope: string, target: ConversationOrderTarget): { key: number; promoted: number } {
		const position = this.remember(scope, target);
		return { key: position.key, promoted: position.promoted };
	}

	promote(scope: string, target: ConversationOrderTarget, eventId?: string) {
		const position = this.remember(scope, target);
		if (eventId) {
			const key = JSON.stringify([scope, target.sessionId || target.id, eventId]);
			if (this.submittedEvents.has(key)) return;
			this.submittedEvents.add(key);
			if (this.submittedEvents.size > 512) this.submittedEvents.delete(this.submittedEvents.values().next().value!);
		}
		position.promoted = ++this.version;
		this.promoteAncestors(position);
		for (const listener of this.listeners) listener();
	}

	/** 显式刷新某作用域时允许下一批快照按真实 modified 重排（保留已发送置顶的 promoted 顺序） */
	refreshScope(scope: string) {
		if (!this.initialized.delete(scope)) return;
		this.bottom.delete(scope);
		this.top.delete(scope);
		this.version++;
		for (const listener of this.listeners) listener();
	}

	clear() {
		this.positions.clear();
		this.initialized.clear();
		this.bottom.clear();
		this.top.clear();
		this.submittedEvents.clear();
		this.nextKey = 0;
		this.version++;
		for (const listener of this.listeners) listener();
	}
}

export const conversationOrder = new ConversationOrder();

export function recordUserPrompt(
	state: { engine?: string; cwd: string; conversationId: string; sessionId?: string; sessionFile?: string },
	conversations: readonly (ConversationOrderTarget & { cwd: string })[],
	eventId?: string,
) {
	const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]));
	const active = byId.get(state.conversationId);
	const target = {
		...active,
		id: state.conversationId,
		sessionId: state.sessionId || active?.sessionId,
		sessionFile: state.sessionFile || active?.sessionFile,
	};
	const ancestry: ConversationOrderTarget[] = [target];
	const visited = new Set([target.id]);
	let root = active;
	while (root?.parentId && !visited.has(root.parentId)) {
		const parent = byId.get(root.parentId);
		if (!parent) break;
		visited.add(root.parentId);
		ancestry.push(parent);
		root = parent;
	}
	const scope = conversationOrderScope("all", root?.cwd ?? state.cwd);
	conversationOrder.observe(scope, ancestry, false);
	conversationOrder.promote(scope, target, eventId);
}

export function useConversationOrderVersion(): number {
	return useSyncExternalStore(conversationOrder.subscribe, conversationOrder.getSnapshot);
}
