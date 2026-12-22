import type { EngineId, NativeCliConfig, NativeCliConversation } from "../protocol.js";
import { ENGINE_CATALOG, isEngineId, isNativeCliEngineId, resolveStorageGroupDelegate } from "../engine-catalog.js";
import { normalizePathKey } from "../client-state.js";

/** 未传入隐藏集合时复用同一个空集合，避免每次解析临时分配。 */
const EMPTY_HIDDEN: ReadonlySet<string> = new Set<string>();

/** 解析对话归属时的路由上下文。 */
export interface ResolveConversationOptions {
	activeEngine: EngineId;
	hiddenEngines?: ReadonlySet<string>;
	availableEngines?: readonly EngineId[];
	explicit?: unknown;
}

/** 解析会话归属时的路由上下文。 */
export interface ResolveSessionOptions {
	sessionId?: string;
	activeEngine: EngineId;
	hiddenEngines?: ReadonlySet<string>;
	availableEngines?: readonly EngineId[];
	explicit?: unknown;
	fallbackResolve?: (path: string, sessionId?: string) => EngineId | undefined;
}

/**
 * 引擎路由表：把原先散落在 MultiEngineBroker 里的 4 组状态映射收敛为单一数据结构。
 * - 对话 ID -> 引擎；
 * - 归一化路径键 / sessionId -> 引擎；
 * - 原生 CLI 对话 ID 集合；
 * - 原生 CLI 会话键集合（归一化路径键与 sessionId）。
 * 所有查询统一经过存储组委托（隐藏引擎的同组替代），保证与引擎目录元数据单源一致。
 */
export class EngineRoutingTable {
	private readonly convEngineMap = new Map<string, EngineId>();
	private readonly sessionEngineMap = new Map<string, EngineId>();
	private readonly nativeCliConvIds = new Set<string>();
	private readonly nativeCliSessionKeys = new Set<string>();

	/**
	 * 用某引擎最新的对话列表整体替换该引擎原有对话归属；
	 * 若该引擎是原生 CLI 宿主，同步重建 `nativeCliConvIds`。
	 */
	replaceEngineConversations(
		engine: EngineId,
		conversations: readonly { id: string; nativeCli?: NativeCliConversation | boolean }[],
	): void {
		for (const [id, owner] of this.convEngineMap.entries()) {
			if (owner === engine) this.convEngineMap.delete(id);
		}
		for (const conv of conversations) {
			this.convEngineMap.set(conv.id, engine);
		}
		if (isEngineId(engine) && ENGINE_CATALOG[engine].hostsNativeCli) {
			this.nativeCliConvIds.clear();
			for (const conv of conversations) {
				if (conv.nativeCli) this.nativeCliConvIds.add(conv.id);
			}
		}
	}

	/** 登记单条对话归属（如 elsewhere / 对端运行中条目），空 ID 直接忽略。 */
	registerConversationOwner(convId: string, engine: EngineId): void {
		if (!convId) return;
		this.convEngineMap.set(convId, engine);
	}

	/** 直接读取已登记的原始对话归属（不做隐藏委托），供 dismiss / rename / pin 精确命中原引擎。 */
	getRawConversationEngine(convId: string): EngineId | undefined {
		return this.convEngineMap.get(convId);
	}

	/**
	 * 解析对话应路由到的引擎：
	 * 优先合法的 explicit 引擎，其次查对话归属表，最终统一经存储组委托映射。
	 */
	resolveConversationEngine(id: string, opts: ResolveConversationOptions): EngineId | undefined {
		const raw = isNativeCliEngineId(opts.explicit) ? opts.explicit : this.convEngineMap.get(id);
		if (raw === undefined) return undefined;
		return resolveStorageGroupDelegate(
			raw,
			opts.activeEngine,
			opts.hiddenEngines ?? EMPTY_HIDDEN,
			opts.availableEngines,
		);
	}

	/**
	 * 记录会话键（路径键或 sessionId）-> 引擎归属；
	 * 已有不同归属且新引擎不是当前活动引擎时保留原归属（冲突以活动引擎优先）。
	 */
	rememberSessionEngine(key: string | undefined, engine: EngineId, activeEngine: EngineId): void {
		if (!key) return;
		const prev = this.sessionEngineMap.get(key);
		if (prev && prev !== engine && engine !== activeEngine) return;
		this.sessionEngineMap.set(key, engine);
	}

	/**
	 * 批量记录某引擎上报的会话归属（归一化路径键 + sessionId）；
	 * 原生 CLI 宿主引擎还会同步维护 `nativeCliSessionKeys`（nativeCli 为真则加入，否则移除）。
	 */
	recordEngineSessions(
		engine: EngineId,
		sessions: readonly { path: string; sessionId?: string; nativeCli?: NativeCliConfig | boolean }[],
		activeEngine: EngineId,
	): void {
		const hostsNativeCli = isEngineId(engine) && ENGINE_CATALOG[engine].hostsNativeCli;
		for (const session of sessions) {
			const pathKey = normalizePathKey(session.path);
			this.rememberSessionEngine(pathKey, engine, activeEngine);
			this.rememberSessionEngine(session.sessionId, engine, activeEngine);
			if (!hostsNativeCli) continue;
			if (session.nativeCli) {
				if (pathKey) this.nativeCliSessionKeys.add(pathKey);
				if (session.sessionId) this.nativeCliSessionKeys.add(session.sessionId);
			} else {
				if (pathKey) this.nativeCliSessionKeys.delete(pathKey);
				if (session.sessionId) this.nativeCliSessionKeys.delete(session.sessionId);
			}
		}
	}

	/** 将归并/映射后的可见会话或搜索结果引擎归属写回会话归属表。 */
	recordVisibleSessions(
		sessions: readonly { path: string; sessionId?: string; engine?: EngineId }[],
		activeEngine: EngineId,
	): void {
		for (const session of sessions) {
			if (!session.engine) continue;
			this.rememberSessionEngine(normalizePathKey(session.path), session.engine, activeEngine);
			this.rememberSessionEngine(session.sessionId, session.engine, activeEngine);
		}
	}

	/**
	 * 解析会话应路由到的引擎：
	 * 优先合法的 explicit 引擎，其次归一化路径键、sessionId，最后调用 fallbackResolve；
	 * 最终结果统一经存储组委托映射。
	 */
	resolveSessionEngine(path: string, opts: ResolveSessionOptions): EngineId | undefined {
		let raw: EngineId | undefined;
		if (isNativeCliEngineId(opts.explicit)) {
			raw = opts.explicit;
		} else {
			raw = this.sessionEngineMap.get(normalizePathKey(path));
			if (raw === undefined && opts.sessionId) {
				raw = this.sessionEngineMap.get(opts.sessionId);
			}
			if (raw === undefined) {
				raw = opts.fallbackResolve?.(path, opts.sessionId);
			}
		}
		if (raw === undefined) return undefined;
		return resolveStorageGroupDelegate(
			raw,
			opts.activeEngine,
			opts.hiddenEngines ?? EMPTY_HIDDEN,
			opts.availableEngines,
		);
	}

	/** 该对话是否由原生 CLI 宿主承接。 */
	isNativeCliConversation(convId: string): boolean {
		return this.nativeCliConvIds.has(convId);
	}

	/** 该会话（归一化路径键或 sessionId 任一命中）是否由原生 CLI 宿主承接。 */
	isNativeCliSession(path: string, sessionId?: string): boolean {
		const pathKey = normalizePathKey(path);
		return Boolean(
			(pathKey && this.nativeCliSessionKeys.has(pathKey)) || (sessionId && this.nativeCliSessionKeys.has(sessionId)),
		);
	}

	/** 一次性清空全部 4 组内部状态（连接销毁 / 重置时调用）。 */
	clear(): void {
		this.convEngineMap.clear();
		this.sessionEngineMap.clear();
		this.nativeCliConvIds.clear();
		this.nativeCliSessionKeys.clear();
	}
}
