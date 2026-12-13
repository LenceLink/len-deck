/**
 * 跨引擎会话公共规则：Pi（agent-service）/ universal / dsh 三个会话实现共用的最小集合。
 *
 * 这里只放**不依赖任何运行时对象**的纯规则与常量。本文件刻意零 import：
 * `tests/unit/arch-boundaries.test.ts` 要求 `server/domains/*` 不得反向引用巨型/入口模块，
 * 零依赖是保证这条约束永不回流的最省事做法。
 */

/**
 * 快照节流间隔（毫秒）。三处会话实现原先各写一份 `60`，统一到此处作为唯一单源。
 * 注意：`server/pi-session-helpers.ts` 另有一份同名常量（不在本次改造白名单内），
 * 后续应改为 re-export 本文件，避免长期存在两份字面量。
 */
export const SNAPSHOT_INTERVAL_MS = 60;

/**
 * 默认（未命名）标题集合：取 universal 与 dsh 两套实现的**并集**。
 * - universal 版：空串也算默认，另含「新对话 / New chat / New Chat / 对话 / Chat」；
 * - dsh 版：只认「新对话 / New chat」，且不 trim、不认空串。
 * 合并后比任一旧实现都更宽：空串/纯空白统一按默认处理（dsh 各调用点原意就是「未命名即默认」），
 * 旧实现认得的标题全部保留，因此不会把已有单测里「已命名」的标题误判成默认。
 */
export const DEFAULT_TITLES: readonly string[] = ["新对话", "New chat", "New Chat", "对话", "Chat"];

const DEFAULT_TITLE_SET: ReadonlySet<string> = new Set(DEFAULT_TITLES);

/** 标题是否为默认/未命名标题（空、纯空白、或命中 {@link DEFAULT_TITLES}）。 */
export function isDefaultTitle(title?: string | null): boolean {
	const trimmed = String(title ?? "").trim();
	return trimmed === "" || DEFAULT_TITLE_SET.has(trimmed);
}

/** 已提示过的用户提问去重集合上限（原本是只增不减的 Set，长跑进程里逐轮累积）。 */
export const MAX_NOTIFIED_QUESTIONS = 2000;
/** 按会话缓存的 turn diff 上限（原本是只增不减的 Map，会话关掉后也不回收）。 */
export const MAX_TURN_DIFF_CACHE = 200;
/** universal 会话的 marker 来源表上限（按 conv.id 记账，仅重命名回调会读）。 */
export const MAX_MARKER_ORIGINS = 500;

/**
 * 只增不减容器的通用容量上限（Map / Set 都满足该形状）：超限时按插入顺序淘汰最老条目。
 * Map / Set 的迭代顺序就是插入顺序，因此「淘汰最老」不需要额外记时间戳。
 */
export function capEntries<K>(
	container: { readonly size: number; keys(): IterableIterator<K>; delete(key: K): boolean },
	max: number,
): void {
	if (max <= 0) {
		for (const key of [...container.keys()]) container.delete(key);
		return;
	}
	while (container.size > max) {
		const oldest = container.keys().next();
		if (oldest.done) return;
		container.delete(oldest.value);
	}
}

/**
 * 删除 Map / Set 里所有以 `prefix` 开头的键，返回删除条数。
 * 用于会话移除时清理「按 `sessionId:` 前缀记账」的容器，不必让容器自己维护反向索引。
 */
export function deletePrefixedEntries<K extends string>(
	container: { keys(): IterableIterator<K>; delete(key: K): boolean },
	prefix: string,
): number {
	let removed = 0;
	for (const key of [...container.keys()]) {
		if (key.startsWith(prefix) && container.delete(key)) removed += 1;
	}
	return removed;
}
