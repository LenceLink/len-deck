/**
 * Pi 引擎 Layer 1：实例级协作者依赖缓存与共享核心视图原语。
 *
 * 设计目标：
 * 1. 性能：消除热路径（如每次流式 handlePiSessionEvent / runPiPrompt）重复 new 含 20~50 个闭包的大 deps 对象，
 *    按宿主实例以 WeakMap 缓存一次，会话 GC 后自动释放，零内存泄漏；
 * 2. 兼容：不依赖构造函数初始化，100% 兼容 Object.create(ClientSession.prototype) 与测试假体 .call()；
 * 3. 安全：通过 getter 透传宿主可变属性引用，避免缓存陈旧字段。
 */

const depsCacheByOwner = new WeakMap<object, Map<string, unknown>>();

/**
 * 按宿主实例 + 键名惰性获取并缓存协作者依赖对象。
 * 同一宿主实例多次调用返回严格同一对象引用（===），避免高频热路径重复分配闭包。
 */
export function getOrCreatePiDeps<T>(owner: object, key: string, factory: () => T): T {
	let bucket = depsCacheByOwner.get(owner);
	if (!bucket) {
		bucket = new Map<string, unknown>();
		depsCacheByOwner.set(owner, bucket);
	}
	if (bucket.has(key)) {
		return bucket.get(key) as T;
	}
	const created = factory();
	bucket.set(key, created);
	return created;
}

/** 主动清空某个宿主实例的依赖缓存（用于 dispose 或测试重置） */
export function invalidatePiDepsCache(owner: object): void {
	depsCacheByOwner.delete(owner);
}

/** 仅用于单测核验某宿主实例是否已命中缓存条目 */
export function hasCachedPiDeps(owner: object, key: string): boolean {
	return depsCacheByOwner.get(owner)?.has(key) ?? false;
}
