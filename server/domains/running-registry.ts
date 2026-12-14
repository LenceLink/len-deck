/**
 * 跨客户端运行态统一注册表（服务端共享域，纯内存、零 IO）。
 *
 * 各引擎（pi / universal / dsh / durable）在自己的客户端里只看得见自己那几路会话，
 * 但左栏的「运行中转圈标记」需要跨端一致。本模块是各引擎在 MultiEngineBroker 汇聚点
 * 上报运行态的唯一落点：
 * - `listPeerRunning` 给出跨端可见的运行中快照，供其他客户端补转圈标记；
 * - `onRunEvent` 送出显式的 started / finished 事件，供上层会话索引消费。
 *
 * 边界：只依赖 `../protocol.js` 的纯类型，不 import 任何其他 `server/domains/*`，也不碰 IO。
 */
import type { ConversationSummary, EngineId } from "../protocol.js";

/** 运行态事件：started = 本端开始流式，finished = 停流或从列表消失（不等于回合成功） */
export interface RunningSessionEvent {
	kind: "started" | "finished";
	clientId: string;
	engine: EngineId;
	conversation: ConversationSummary;
}

/** 他端运行态条目过滤（首个参数即注册表内部条目，便于按客户端/引擎/对话裁剪） */
export type RunningPeerFilter = (entry: {
	clientId: string;
	engine: EngineId;
	conversation: ConversationSummary;
}) => boolean;

/** 他端注入条目的 id 前缀：来自本进程其他客户端，不能再回灌注册表（否则 A→注册表→B→注册表→A 循环回写） */
const INJECTED_ID_PREFIXES = ["peer:", "peerfile:", "elsewhere:"] as const;

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

/**
 * 稳定会话键：优先会话文件（跨端唯一），其次引擎会话 id，最后对话 id。
 * 局部轻量归一，不跨 domain 复用（域间禁止互相 import）。
 */
function stableConversationKey(c: ConversationSummary): string {
	const file = c.sessionFile?.trim();
	if (file) {
		const unified = file.replace(/\\/g, "/").replace(/\/+$/, "");
		// Windows 盘符路径大小写不敏感：同一文件的两种写法必须算同一条，否则去重会漏
		const fold = process.platform === "win32" || WINDOWS_DRIVE_RE.test(unified) ? unified.toLowerCase() : unified;
		return `file:${fold}`;
	}
	const sessionId = c.sessionId?.trim();
	if (sessionId) return `sid:${sessionId}`;
	return `id:${c.id}`;
}

/** 关键摘要字段签名：任一变化都要让他端重绘（标题/落盘位置/提问态/活跃时间/工作目录） */
function summarySignature(c: ConversationSummary): string {
	return JSON.stringify([
		c.title,
		c.sessionFile ?? "",
		c.sessionId ?? "",
		c.hasQuestion === true,
		c.modified ?? 0,
		c.cwd,
	]);
}

/** 是否为「本客户端自己」的运行中会话：排除他端注入条目，避免循环回写 */
function isLocalRunning(c: ConversationSummary): boolean {
	if (c.isStreaming !== true) return false;
	const id = c.id ?? "";
	return !INJECTED_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/** 导出给其他客户端的稳定 id：各端局部 cN 会撞车，优先 sessionId，其次 uconv-*，最后加客户端前缀 */
function peerIdOf(ownerClientId: string, c: ConversationSummary): string {
	if (c.sessionId) return c.sessionId;
	if (c.id.startsWith("uconv-")) return c.id;
	return `peer:${ownerClientId}:${c.id}`;
}

/**
 * 进程级跨客户端运行态注册表。
 *
 * 每个 (clientId, engine) 保留一份「上次上报的运行中快照」，据此差分出 started / finished；
 * 快照集合或关键字段变化时通知 peer 变更，让各连接的 broker 重算合并列表。
 */
export class GlobalRunningRegistry {
	/** clientId -> engine -> 稳定键 -> 上次上报的运行中会话 */
	private readonly snapshots = new Map<string, Map<EngineId, Map<string, ConversationSummary>>>();
	private readonly runListeners = new Set<(event: RunningSessionEvent) => void>();
	private readonly peerListeners = new Set<(sourceClientId: string, engine: EngineId) => void>();

	onRunEvent(listener: (event: RunningSessionEvent) => void): () => void {
		this.runListeners.add(listener);
		return () => {
			this.runListeners.delete(listener);
		};
	}

	onPeerChange(listener: (sourceClientId: string, engine: EngineId) => void): () => void {
		this.peerListeners.add(listener);
		return () => {
			this.peerListeners.delete(listener);
		};
	}

	/**
	 * 上报某个客户端某个引擎当前的全部会话（引擎原始帧，含空闲会话）：
	 * - 只收录本客户端自己的流式会话（他人的注入条目已被过滤）；
	 *   所以「本次已停流或从列表消失」必然表现为从上一次快照里消失；
	 * - 返回本次差分出的运行态事件并同步通知 onRunEvent 监听器。
	 */
	reportClientEngine(
		clientId: string,
		engine: EngineId,
		conversations: readonly ConversationSummary[],
	): RunningSessionEvent[] {
		const next = new Map<string, ConversationSummary>();
		const latestByKey = new Map<string, ConversationSummary>();
		for (const conv of conversations) {
			const key = stableConversationKey(conv);
			latestByKey.set(key, conv);
			// 同一快照里重复出现（同一会话文件/会话 id）时保留首条，与 elsewhere 汇总的取首个语义一致
			if (!isLocalRunning(conv) || next.has(key)) continue;
			next.set(key, conv);
		}

		const byEngine = this.snapshots.get(clientId) ?? new Map<EngineId, Map<string, ConversationSummary>>();
		const prev = byEngine.get(engine) ?? new Map<string, ConversationSummary>();

		const events: RunningSessionEvent[] = [];
		let changed = false;
		for (const [key, conv] of next) {
			const before = prev.get(key);
			if (!before) {
				events.push({ kind: "started", clientId, engine, conversation: conv });
				changed = true;
			} else if (summarySignature(before) !== summarySignature(conv)) {
				changed = true;
			}
		}
		for (const [key, before] of prev) {
			if (next.has(key)) continue;
			// 已停流或已从列表消失：尽量带上最新摘要（标题可能刚被改过），但明确标为非流式
			const latest = latestByKey.get(key);
			events.push({ kind: "finished", clientId, engine, conversation: { ...(latest ?? before), isStreaming: false } });
			changed = true;
		}

		// 先落状态再发事件：监听器可以安全地回查注册表
		if (next.size > 0) byEngine.set(engine, next);
		else byEngine.delete(engine);
		if (byEngine.size > 0) this.snapshots.set(clientId, byEngine);
		else this.snapshots.delete(clientId);

		for (const event of events) this.emitRunEvent(event);
		if (changed) this.emitPeerChange(clientId, engine);
		return events;
	}

	/**
	 * 客户端或引擎会话实例销毁时清理其运行态记录（可按单引擎清理）。
	 * 断线不等于回合完成：只触发列表重绘，**不发 finished**（避免把仍在跑的会话误标成已完成）。
	 */
	removeClient(clientId: string, engine?: EngineId): void {
		const byEngine = this.snapshots.get(clientId);
		if (!byEngine) return;
		if (engine) {
			const entries = byEngine.get(engine);
			if (!entries) return;
			byEngine.delete(engine);
			if (byEngine.size === 0) this.snapshots.delete(clientId);
			if (entries.size > 0) this.emitPeerChange(clientId, engine);
			return;
		}
		this.snapshots.delete(clientId);
		for (const [eng, entries] of byEngine) {
			if (entries.size > 0) this.emitPeerChange(clientId, eng);
		}
	}

	/** 汇总其他客户端当前正在流式运行的会话（按 engine + 稳定会话键去重），可直接并入左栏运行中列表 */
	listPeerRunning(excludeClientId: string, filter?: RunningPeerFilter): ConversationSummary[] {
		const deduped = new Map<string, ConversationSummary>();
		for (const [clientId, byEngine] of this.snapshots) {
			if (clientId === excludeClientId) continue;
			for (const [engine, entries] of byEngine) {
				for (const conversation of entries.values()) {
					if (filter && !filter({ clientId, engine, conversation })) continue;
					const key = `${engine}|${stableConversationKey(conversation)}`;
					if (deduped.has(key)) continue;
					deduped.set(key, {
						...conversation,
						// 局部 cN 对话 id 会跨端撞车：换成稳定 id 再对外，客户端才能区分不同端的同一编号
						id: peerIdOf(clientId, conversation),
						engine,
						rowKind: "open",
						isStreaming: true,
					});
				}
			}
		}
		return [...deduped.values()].sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0) || a.id.localeCompare(b.id));
	}

	private emitRunEvent(event: RunningSessionEvent): void {
		for (const listener of this.runListeners) {
			try {
				listener(event);
			} catch (err) {
				console.warn(`[running-registry] run listener failed: ${(err as Error)?.message ?? err}`);
			}
		}
	}

	private emitPeerChange(sourceClientId: string, engine: EngineId): void {
		for (const listener of this.peerListeners) {
			try {
				listener(sourceClientId, engine);
			} catch (err) {
				console.warn(`[running-registry] peer listener failed: ${(err as Error)?.message ?? err}`);
			}
		}
	}
}
