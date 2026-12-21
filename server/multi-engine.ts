import { isNativeCliEngineId } from "./engine-catalog.js";
import { buildEngineHandoffPrompt, extractHandoffSource } from "./engine-handoff.js";
import { isConcurrentHostCommand } from "./domains/command-routing.js";
import { buildRemovedProjectKeys, mergeProjectLists, normalizePathKey } from "./domains/project-registry.js";
import { normalizeSessionKey } from "./domains/session-identity.js";
import type { DispatchSession, EngineService } from "./engine-service.js";
import type { GlobalRunningRegistry } from "./domains/running-registry.js";
import { deleteSessionWithLifecycle } from "./session-lifecycle.js";
import { UnifiedSessionIndex } from "./unified-sessions.js";
import type {
	ClientMessage,
	ConversationSummary,
	ElsewhereRunning,
	EngineId,
	ProjectSummary,
	ServerMessage,
	SessionSearchResult,
	SessionSummary,
} from "./protocol.js";
import { createLogger } from "./logger.js";

const CLI_OVERLAY_FRAME_TYPES = new Set<ServerMessage["type"]>([
	"snapshot",
	"snapshot_delta",
	"earlier_messages",
	"tool_delta",
	"message_delta",
	"terminal_output",
	"terminal_list",
	"terminal_exit",
	"native_cli_event",
	"native_cli_prompt_submitted",
	"terminal_cli_paste_result",
	"new_chat_result",
]);

interface AttachedEngine {
	engine: EngineId;
	service: EngineService;
	cs?: DispatchSession;
	readyPromise: Promise<DispatchSession>;
	sink: (msg: ServerMessage) => void;
}

interface StoredConversations {
	conversations: ConversationSummary[];
	activeId: string;
	elsewhere?: ElsewhereRunning[];
}

interface PendingSearch {
	reqId: number;
	query: string;
	expected: Set<EngineId>;
	received: Set<EngineId>;
	results: SessionSearchResult[];
	anyOk: boolean;
	timer: ReturnType<typeof setTimeout>;
}

const multiEngineLog = createLogger("multi-engine");

export interface MultiEngineBrokerOptions {
	clientId: string;
	initialEngine: EngineId;
	allEngines: readonly EngineId[];
	ensureEngine: (engine: EngineId) => EngineService;
	probeEngine: (engine: EngineId, force?: boolean) => Promise<{ installed: boolean; packageName?: string }>;
	send: (msg: ServerMessage) => boolean | void;
	sendShared: (msg: ServerMessage) => void;
	buildReady: (engine: EngineId) => ServerMessage;
	onEngineChanged: (engine: EngineId) => void;
	onAfterActiveAttach?: (engine: EngineId, cs: DispatchSession) => void;
	sessionIndex?: UnifiedSessionIndex;
	/** 返回用户隐藏的引擎列表，后台预挂载阶段将跳过这些引擎 */
	getHiddenEngines?: () => ReadonlySet<string> | readonly string[];
	/** 返回已删除项目墓碑列表，防止多引擎聚合期间被旧引擎缓存回填 */
	getRemovedProjects?: () => readonly string[];
	/** 跨客户端运行态注册表：本连接所有引擎在汇聚点统一上报，并补上他端的流式转圈条目 */
	runningRegistry?: GlobalRunningRegistry;
	/** pi 是否走独占 elsewhere 模式（true 时不再额外补 pi 的跨端转圈条目，沿用原行为） */
	isPiElsewhereEnabled?: () => boolean;
	/** 返回已实例化的引擎实例及其 engine id（供跨引擎 Room 探测，不额外实例化引擎） */
	activeEngineServices?: () => ReadonlyArray<{ engine: EngineId; service: EngineService }>;
	/** 返回用户设置的全局默认引擎；未设置（跟随系统）时返回 undefined */
	getDefaultEngine?: () => EngineId | undefined;
	/** 空白新会话页切换引擎成功后同步全局默认引擎绑定 */
	onDefaultEngineSelected?: (engine: EngineId) => void;
}

function isBlankNewChatConv(c: ConversationSummary): boolean {
	return c.messageCount === 0 && !c.isStreaming && !c.completionPending && !c.hasQuestion;
}

/**
 * 连接级多引擎聚合路由器：
 * - 让所有已安装引擎的运行中对话与历史会话合并展示在同一个列表中（各自标注 `engine`）；
 * - 只有当前活动引擎输出主聊天区帧（`snapshot` / `models` / `settings` 等）；
 * - 新建、切换、删除对话/历史时自动路由到对应引擎，无需用户手动切全局引擎。
 */
export class MultiEngineBroker {
	private activeEngine: EngineId;
	private cliOverlayActive = false;
	private disposed = false;
	private switchSeq = 0;
	private bgMountPromise: Promise<void> | null = null;
	private readonly attached = new Map<EngineId, AttachedEngine>();
	private readonly conversationsByEngine = new Map<EngineId, StoredConversations>();
	private readonly projectsByEngine = new Map<EngineId, ProjectSummary[]>();
	private readonly sessionIndex: UnifiedSessionIndex;
	private readonly convEngineMap = new Map<string, EngineId>();
	private readonly sessionEngineMap = new Map<string, EngineId>();
	private readonly needsFullSnapshot = new Set<EngineId>();
	private pendingSessionTarget: { engine: EngineId; pathKey: string; sessionId: string; setAt: number } | null = null;
	private readonly preparingSwitchEngines = new Map<EngineId, number>();
	private readonly nativeCliConvIds = new Set<string>();
	private readonly nativeCliSessionKeys = new Set<string>();
	private readonly requestedProjectPaths = new Set<string>();
	private readonly pendingSearches = new Map<number, PendingSearch>();
	private readonly pendingHandoffs = new Map<EngineId, string>();
	private readonly lastNonEmptyConvIdByEngine = new Map<EngineId, string>();
	private lastMergedConversationsDigest: string | null = null;
	private lastMergedProjectsDigest: string | null = null;
	private readonly unsubscribeRunningPeer?: () => void;
	private readonly unsubscribeSessionsChanged?: () => void;
	private readonly peerSessionTimers = new Map<string, { cwd: string; timer: ReturnType<typeof setTimeout> }>();
	private routeTail: Promise<void> = Promise.resolve();

	constructor(private readonly options: MultiEngineBrokerOptions) {
		this.activeEngine = options.initialEngine;
		this.sessionIndex = options.sessionIndex ?? new UnifiedSessionIndex();
		// 其他客户端运行态变化时重算合并列表；自己上报引起的变化由本端 conversations 帧自行收敛
		this.unsubscribeRunningPeer = options.runningRegistry?.onPeerChange((sourceClientId) => {
			if (sourceClientId === options.clientId) return;
			this.emitMergedConversations();
		});
		// 其他客户端或后台回合结束导致共享历史索引变更时，按项目防抖（350ms）推送合并历史列表
		this.unsubscribeSessionsChanged = this.sessionIndex.onSessionsChanged((cwdKey, cwd, sourceClientId) => {
			if (this.disposed) return;
			if (sourceClientId && sourceClientId === options.clientId) return;
			const activeCwd = this.getActiveSession()?.cwd;
			const activeKey = activeCwd ? normalizePathKey(activeCwd) : "";
			if (cwdKey !== activeKey && !this.requestedProjectPaths.has(cwdKey)) return;
			this.schedulePeerSessionsEmit(cwdKey, cwd);
		});
	}

	getActiveEngine(): EngineId {
		return this.activeEngine;
	}

	getActiveSession(): DispatchSession | undefined {
		const engine = this.cliOverlayActive ? "pi" : this.activeEngine;
		return this.attached.get(engine)?.cs;
	}

	async attachInitial(): Promise<DispatchSession> {
		const cs = await this.ensureAttached(this.activeEngine);
		this.bgMountPromise = this.mountBackgroundEngines();
		return cs;
	}

	/** 安装新引擎后即时挂载到当前连接，无需重启服务。 */
	async refreshInstalledEngines(): Promise<void> {
		const p = this.mountBackgroundEngines();
		this.bgMountPromise = p;
		await p;
	}

	private async mountBackgroundEngines(): Promise<void> {
		// 让出宏任务，避免与首屏渲染和初始活动引擎争夺 CPU/IO
		await new Promise<void>((r) => setTimeout(r, 0));
		if (this.disposed) return;
		const activeCwd = this.getActiveSession()?.cwd;
		const rawHidden = this.options.getHiddenEngines?.();
		const hiddenSet = rawHidden instanceof Set ? rawHidden : new Set(rawHidden ?? []);
		const others = this.options.allEngines
			.filter((e) => {
				if (e === this.activeEngine) return false;
				// 跳过用户已隐藏的引擎，避免后台无谓探测与预挂载占用内存；切回时仍可按需挂载
				if (hiddenSet.has(e)) return false;
				// agy 与 agy-acp 共用同一会话目录；仅在同组另一分支也未隐藏时按当前活动分支挂载，避免重复扫描；
				// 若 agy 被隐藏而 agy-acp 未隐藏，则保留 agy-acp 以继续扫描原生 agy-* 会话。
				if (this.activeEngine === "agy-acp" && e === "agy") return false;
				if (this.activeEngine !== "agy-acp" && e === "agy-acp" && !hiddenSet.has("agy")) return false;
				return true;
			})
			// agy-quick / agy-q 独立路径但非编码主路径，放队列末尾预挂载，优先保证主力引擎即时热切换
			.sort((a, b) => {
				const aQuick = a === "agy-quick" || a === "agy-q";
				const bQuick = b === "agy-quick" || b === "agy-q";
				return aQuick === bQuick ? 0 : aQuick ? 1 : -1;
			});
		const mountOne = async (engine: EngineId): Promise<void> => {
			if (this.disposed || this.attached.has(engine)) return;
			try {
				if (engine !== "pi") {
					const probe = await this.options.probeEngine(engine);
					if (!probe.installed) return;
				}
				if (this.disposed || this.attached.has(engine)) return;
				const cs = await this.ensureAttached(engine);
				if (this.disposed) return;
				void cs.pushProjects();
				void cs.refreshSessions();
				const seenCwdKeys = new Set<string>();
				const csCwdKey = normalizePathKey(cs.cwd);
				if (csCwdKey) seenCwdKeys.add(csCwdKey);
				const pushCwdOnce = (cwd: string | undefined) => {
					if (!cwd) return;
					const key = normalizePathKey(cwd);
					if (!key || seenCwdKeys.has(key)) return;
					seenCwdKeys.add(key);
					void cs.pushSessionsForCwd?.(cwd);
				};
				pushCwdOnce(activeCwd);
				for (const reqPath of this.requestedProjectPaths) {
					pushCwdOnce(reqPath);
				}
			} catch (err) {
				multiEngineLog.warn("engine_premount_failed", {
					clientId: this.options.clientId,
					engine,
					error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
				});
			}
		};
		const BG_CONCURRENCY = 4;
		for (let i = 0; i < others.length; i += BG_CONCURRENCY) {
			if (this.disposed) return;
			await Promise.all(others.slice(i, i + BG_CONCURRENCY).map(mountOne));
		}
	}

	ensureAttached(engine: EngineId): Promise<DispatchSession> {
		const existing = this.attached.get(engine);
		if (existing) return existing.readyPromise;
		const service = this.options.ensureEngine(engine);
		const sink = (msg: ServerMessage) => this.handleEngineFrame(engine, msg);
		const entry: AttachedEngine = {
			engine,
			service,
			sink,
			readyPromise: service
				.attach(this.options.clientId, sink, this.options.sendShared)
				.then((cs) => {
					if (this.disposed) {
						try {
							service.detach(this.options.clientId, sink);
						} catch {}
						return cs;
					}
					entry.cs = cs;
					return cs;
				})
				.catch((err) => {
					// attach 失败时清除缓存条目，允许后续重试而非永久卡死在 rejected Promise 上
					multiEngineLog.warn("engine_attach_failed", {
						clientId: this.options.clientId,
						engine,
						error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
					});
					if (this.attached.get(engine) === entry) {
						this.attached.delete(engine);
					}
					throw err;
				}),
		};
		this.attached.set(engine, entry);
		return entry.readyPromise;
	}

	/** 外部共享观战接管 switch_session 时主动清除待匹配目标，避免残留 15s 吞掉后续快照帧 */
	clearPendingSessionTarget(): void {
		this.pendingSessionTarget = null;
	}

	private handleEngineFrame(engine: EngineId, msg: ServerMessage): void {
		if (this.disposed) return;
		if (msg.type === "conversations") {
			if (
				engine !== this.activeEngine &&
				msg.conversations.length === 0 &&
				!(msg.elsewhere && msg.elsewhere.length > 0) &&
				!this.conversationsByEngine.has(engine)
			) {
				return;
			}
			const tagged: ConversationSummary[] = msg.conversations.map((c) => ({ ...c, engine }));
			const activeConv = tagged.find((c) => c.id === msg.activeId);
			if (activeConv && !activeConv.isSubagent && !isBlankNewChatConv(activeConv)) {
				this.lastNonEmptyConvIdByEngine.set(engine, activeConv.id);
			}
			this.conversationsByEngine.set(engine, {
				conversations: tagged,
				activeId: msg.activeId,
				...(msg.elsewhere ? { elsewhere: msg.elsewhere } : {}),
			});
			const isForeground = (this.cliOverlayActive ? "pi" : this.activeEngine) === engine;
			this.options.sessionIndex?.syncEngineConversations(
				engine,
				tagged,
				msg.activeId,
				isForeground,
				this.options.clientId,
			);
			// 运行态（started/finished）由各引擎直接向 GlobalRunningRegistry 上报，不经过 WS 帧，
			// 避免客户端断线后引擎继续跑完回合时漏报 finished 或误报对端。
			for (const [id, owner] of this.convEngineMap.entries()) {
				if (owner === engine) this.convEngineMap.delete(id);
			}
			for (const c of tagged) {
				this.convEngineMap.set(c.id, engine);
			}
			if (engine === "pi") {
				this.nativeCliConvIds.clear();
				for (const c of tagged) {
					if (c.nativeCli) this.nativeCliConvIds.add(c.id);
				}
			}
			this.emitMergedConversations();
			return;
		}
		if (msg.type === "projects") {
			if (engine !== this.activeEngine && msg.projects.length === 0 && !this.projectsByEngine.has(engine)) {
				return;
			}
			this.projectsByEngine.set(engine, msg.projects);
			if (engine !== this.activeEngine && !this.projectsByEngine.has(this.activeEngine)) {
				return;
			}
			this.emitMergedProjects();
			return;
		}
		if (msg.type === "sessions") {
			const activeCs = this.getActiveSession();
			const rawCwd = msg.cwd ?? this.attached.get(engine)?.cs?.cwd ?? activeCs?.cwd;
			const cwdKey = rawCwd ? normalizePathKey(rawCwd) : "";
			const prevHasForCwd = rawCwd
				? this.sessionIndex.listSessions(rawCwd).sessions.some((s) => s.engine === engine)
				: false;
			if (engine !== this.activeEngine && msg.sessions.length === 0 && !prevHasForCwd) {
				return;
			}
			const tagged: SessionSummary[] = msg.sessions.map((s) => ({ ...s, engine }));
			this.sessionIndex.syncEngineSessions(engine, rawCwd, tagged, msg.hasMore, msg.total, this.options.clientId);
			for (const s of tagged) {
				const pathKey = normalizePathKey(s.path);
				this.rememberSessionEngine(pathKey, engine);
				this.rememberSessionEngine(s.sessionId, engine);
				if (engine === "pi") {
					if (s.nativeCli) {
						if (pathKey) this.nativeCliSessionKeys.add(pathKey);
						if (s.sessionId) this.nativeCliSessionKeys.add(s.sessionId);
					} else {
						if (pathKey) this.nativeCliSessionKeys.delete(pathKey);
						if (s.sessionId) this.nativeCliSessionKeys.delete(s.sessionId);
					}
				}
			}
			this.emitMergedSessions(cwdKey, rawCwd);
			return;
		}
		if (msg.type === "session_search_results") {
			const pending = this.pendingSearches.get(msg.reqId);
			if (pending) {
				pending.received.add(engine);
				if (msg.ok) pending.anyOk = true;
				for (const item of msg.results) {
					pending.results.push({ ...item, engine });
				}
				if (pending.received.size >= pending.expected.size) {
					this.flushPendingSearch(msg.reqId);
				}
				return;
			}
		}
		if (this.cliOverlayActive && CLI_OVERLAY_FRAME_TYPES.has(msg.type)) {
			if (engine === "pi") this.options.send(msg);
			return;
		}
		if (engine === this.activeEngine) {
			if (this.preparingSwitchEngines.has(engine) && (msg.type === "snapshot" || msg.type === "snapshot_delta")) {
				// 切引擎准备阶段（ensureAttached / setCwd / newChat / restoreLastNonEmptySession）屏蔽旧会话中间快照，避免前端先闪跳旧会话再跳回
				return;
			}
			if (this.pendingSessionTarget) {
				if (this.pendingSessionTarget.engine !== engine || Date.now() - this.pendingSessionTarget.setAt > 15_000) {
					this.pendingSessionTarget = null;
				} else if (msg.type === "transition_progress" && (msg.phase === "done" || msg.phase === "error")) {
					this.pendingSessionTarget = null;
				} else if (msg.type === "snapshot_delta") {
					return;
				} else if (msg.type === "snapshot") {
					const t = this.pendingSessionTarget;
					const sfKey = normalizePathKey(msg.state?.sessionFile ?? "");
					const sid = msg.state?.sessionId ?? "";
					const cid = msg.state?.conversationId ?? "";
					const matches =
						(Boolean(t.pathKey) &&
							Boolean(sfKey) &&
							(sfKey === t.pathKey || sfKey.endsWith("/" + t.pathKey) || t.pathKey.endsWith("/" + sfKey))) ||
						(Boolean(t.sessionId) && (sid === t.sessionId || cid === t.sessionId));
					if (!matches) return;
					this.pendingSessionTarget = null;
				}
			}
			if (msg.type === "snapshot") {
				this.needsFullSnapshot.delete(engine);
				const convId = msg.state?.conversationId;
				if (convId && Array.isArray(msg.state?.messages) && msg.state.messages.length > 0) {
					const conv = this.conversationsByEngine.get(engine)?.conversations.find((c) => c.id === convId);
					if (!conv?.isSubagent) {
						this.lastNonEmptyConvIdByEngine.set(engine, convId);
					}
				}
			} else if (msg.type === "snapshot_delta" && this.needsFullSnapshot.has(engine)) {
				this.needsFullSnapshot.delete(engine);
				const cs = this.attached.get(engine)?.cs;
				if (cs?.flushSnapshot) {
					cs.flushSnapshot(true);
					return;
				}
			}
			this.options.send(msg);
		} else if (msg.type === "notice" && msg.level === "error") {
			this.options.send(msg);
		}
	}

	/**
	 * 探测哪个引擎当前持有匹配目标的活跃 Room / 会话：
	 * 优先当前活动引擎，其次已附着引擎与已实例化引擎；不主动创建新引擎实例。
	 */
	private probeRoomEngine(target: {
		conversationId?: string;
		roomId?: string;
		sessionFile?: string;
		sessionId?: string;
		cwd?: string;
	}): EngineId | undefined {
		const candidates: Array<{ engine: EngineId; service: EngineService }> = [];
		const seen = new Set<EngineService>();
		const add = (engine: EngineId, service: EngineService | undefined) => {
			if (!service || seen.has(service)) return;
			seen.add(service);
			candidates.push({ engine, service });
		};
		const activeEntry = this.attached.get(this.activeEngine);
		if (activeEntry) add(this.activeEngine, activeEntry.service);
		for (const entry of this.attached.values()) add(entry.engine, entry.service);
		const activeServices = this.options.activeEngineServices?.();
		if (activeServices) {
			for (const entry of activeServices) add(entry.engine, entry.service);
		} else {
			// 测试/自定义装配未提供 activeEngineServices 时，退回通过 ensureEngine 遍历已注册引擎
			for (const engine of this.options.allEngines) {
				try {
					add(engine, this.options.ensureEngine(engine));
				} catch {}
			}
		}
		for (const { engine, service } of candidates) {
			try {
				if (service.hasRoom?.(target)) return engine;
			} catch {}
		}
		return undefined;
	}

	/**
	 * 解析 `attach_conversation` / `open_shared_conversation` 的目标引擎：
	 * 优先显式 engine / 已知会话映射，未命中时探测各引擎活跃 Room，均未命中再回落当前引擎或 pi。
	 */
	private resolveAttachTargetEngine(msg: {
		conversationId?: string;
		sessionFile?: string;
		sessionId?: string;
		engine?: EngineId;
	}): EngineId {
		const knownConv = msg.conversationId ? this.resolveConversationEngine(msg.conversationId) : undefined;
		const knownSession = this.resolveSessionEngine(msg.sessionFile ?? "", msg.sessionId, msg.engine);
		const explicit =
			msg.engine && (this.options.allEngines.includes(msg.engine) || isNativeCliEngineId(msg.engine))
				? msg.engine
				: undefined;
		const direct = explicit ?? knownConv ?? knownSession;
		const probed =
			direct ??
			this.probeRoomEngine({
				conversationId: msg.conversationId,
				sessionFile: msg.sessionFile,
				sessionId: msg.sessionId,
			});
		if (probed) return probed;
		// 都未命中：优先当前引擎（若支持 attach_conversation），否则回落 pi
		const current = this.attached.get(this.activeEngine)?.service;
		return current?.attachConversation ? this.activeEngine : "pi";
	}

	private emitMergedConversations(): void {
		if (!this.cliOverlayActive && this.preparingSwitchEngines.has(this.activeEngine)) {
			// 切引擎准备阶段暂缓广播 conversations，避免 activeId 先指向目标引擎旧会话再跳回
			return;
		}
		const merged: ConversationSummary[] = [];
		const seenIndexById = new Map<string, number>();
		const isLiveConv = (c: ConversationSummary): boolean =>
			Boolean(c.isStreaming || c.completionPending || c.hasQuestion);
		const elsewhere: ElsewhereRunning[] = [];
		// 优先收录当前活动引擎的会话条目（避免共享目录的 agy/agy-acp 重复显示）；但若后台引擎同 ID 会话正在运行，必须保留运行态
		const orderedEngines: EngineId[] = [
			this.activeEngine,
			...this.options.allEngines.filter((e) => e !== this.activeEngine),
		];
		for (const engine of orderedEngines) {
			const stored = this.conversationsByEngine.get(engine);
			if (!stored) continue;
			for (const c of stored.conversations) {
				if (c.id && seenIndexById.has(c.id)) {
					const prevIdx = seenIndexById.get(c.id)!;
					if (isLiveConv(c) && !isLiveConv(merged[prevIdx])) {
						merged[prevIdx] = c;
					}
					continue;
				}
				if (c.id) seenIndexById.set(c.id, merged.length);
				merged.push(c);
			}
			if (stored.elsewhere) {
				for (const item of stored.elsewhere) {
					const itemEngine = item.engine ?? engine;
					if (item.convId) this.convEngineMap.set(item.convId, itemEngine);
					elsewhere.push({ ...item, engine: itemEngine });
				}
			}
		}
		// 其他客户端正在流式运行的会话：跨端补齐转圈标记（不与本地条目或 elsewhere 重复）
		const registry = this.options.runningRegistry;
		if (registry) {
			const covered = new Set<string>();
			// 本端已有会话的位置索引（id / sessionId / 会话文件三种面孔），用于把他端运行态就地翻到空闲条目上
			const localIndexById = new Map<string, number>();
			const localIndexByFile = new Map<string, number>();
			merged.forEach((c, idx) => {
				if (c.id) {
					covered.add(`id:${c.id}`);
					localIndexById.set(`id:${c.id}`, idx);
				}
				if (c.sessionId) {
					covered.add(`id:${c.sessionId}`);
					localIndexById.set(`id:${c.sessionId}`, idx);
				}
				const fileKey = normalizePathKey(c.sessionFile ?? "");
				if (fileKey) {
					covered.add(`file:${fileKey}`);
					localIndexByFile.set(`file:${fileKey}`, idx);
				}
			});
			for (const item of elsewhere) {
				const fileKey = normalizePathKey(item.sessionFile ?? "");
				if (fileKey) covered.add(`file:${fileKey}`);
				if (item.convId) covered.add(`id:${item.convId}`);
			}
			// piElsewhereEnabled 开启时 pi 走独占 elsewhere 机制，不再额外补 pi 的跨端条目
			const skipPiPeers = this.options.isPiElsewhereEnabled?.() === true;
			for (const peer of registry.listPeerRunning(this.options.clientId)) {
				if (!peer.engine) continue;
				if (peer.engine === "pi" && skipPiPeers) continue;
				// 本端已打开但空闲（未流式）的同一条会话：就地翻为运行态，让所有引擎都能亮起对端转圈，
				// 且不重复追加条目（保持本端 id/行归属不变）
				const fileKey = normalizePathKey(peer.sessionFile ?? "");
				const localIdx =
					localIndexById.get(`id:${peer.id}`) ??
					(peer.sessionId ? localIndexById.get(`id:${peer.sessionId}`) : undefined) ??
					(fileKey ? localIndexByFile.get(`file:${fileKey}`) : undefined);
				if (localIdx !== undefined) {
					const local = merged[localIdx]!;
					if (local.isStreaming !== true) merged[localIdx] = { ...local, isStreaming: true };
					continue;
				}
				if (covered.has(`id:${peer.id}`)) continue;
				if (peer.sessionId && covered.has(`id:${peer.sessionId}`)) continue;
				if (fileKey && covered.has(`file:${fileKey}`)) continue;
				covered.add(`id:${peer.id}`);
				merged.push(peer);
				// 点击他端运行中条目要路由回它自己的引擎
				this.convEngineMap.set(peer.id, peer.engine);
			}
		}
		const activeId = this.cliOverlayActive
			? (this.conversationsByEngine.get("pi")?.activeId ?? "")
			: (this.conversationsByEngine.get(this.activeEngine)?.activeId ?? "");
		merged.sort((a, b) => {
			if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
			return (b.modified ?? 0) - (a.modified ?? 0);
		});
		const payload: ServerMessage = {
			type: "conversations",
			conversations: merged,
			activeId,
			...(elsewhere.length > 0 ? { elsewhere } : {}),
		};
		// 与上次下发内容完全一致时跳过重复广播，避免多引擎初始化/轮询期间前端高频重渲染
		const digest = JSON.stringify(payload);
		if (digest === this.lastMergedConversationsDigest) return;
		this.lastMergedConversationsDigest = digest;
		this.options.send(payload);
	}

	private emitMergedProjects(): void {
		const removedKeys = this.options.getRemovedProjects
			? buildRemovedProjectKeys(this.options.getRemovedProjects())
			: undefined;
		const merged = mergeProjectLists(this.projectsByEngine.values(), { removedKeys });
		const payload: ServerMessage = { type: "projects", projects: merged };
		// 项目列表内容未变化时跳过重复推送，减少侧栏项目树无意义重绘
		const digest = JSON.stringify(payload);
		if (digest === this.lastMergedProjectsDigest) return;
		this.lastMergedProjectsDigest = digest;
		this.options.send(payload);
	}

	private flushPendingSearch(reqId: number): void {
		const pending = this.pendingSearches.get(reqId);
		if (!pending) return;
		this.pendingSearches.delete(reqId);
		clearTimeout(pending.timer);

		// 去重键只认会话身份（不带 engine）：agy / agy-acp / agy-quick 共用同一会话目录，
		// 同一原生会话会被多个引擎各回一份，键里带 engine 就永远去不掉重。
		const deduped = new Map<string, SessionSearchResult>();
		const pushResult = (item: SessionSearchResult) => {
			const eng = item.engine ?? this.activeEngine;
			const key = normalizeSessionKey(item.sessionId || item.path) || item.path;
			const prev = deduped.get(key);
			if (!prev) {
				deduped.set(key, { ...item, engine: eng });
				return;
			}
			const prevEng = prev.engine ?? this.activeEngine;
			const prevRich = prev.anchors.length > 0;
			const itemRich = item.anchors.length > 0;
			if (eng === this.activeEngine && prevEng !== this.activeEngine) {
				// 活动引擎的副本优先（点击只带 path 的入口才不会解析到兄弟引擎）；
				// 但命中锚点不能丢，活动引擎那份没有时沿用已收集到的锚点。
				deduped.set(key, { ...item, engine: eng, anchors: itemRich ? item.anchors : prev.anchors });
				return;
			}
			// 非活动引擎的副本只在活动引擎那份没有命中锚点时补上锚点，不改归属
			if (!prevRich && itemRich) deduped.set(key, { ...prev, anchors: item.anchors });
		};
		for (const r of pending.results) pushResult(r);
		if (this.options.sessionIndex) {
			for (const r of this.options.sessionIndex.searchSessions(pending.query, undefined, this.activeEngine)) {
				pushResult(r);
			}
		}
		const merged = Array.from(deduped.values()).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
		for (const item of merged) {
			if (!item.engine) continue;
			this.rememberSessionEngine(normalizePathKey(item.path), item.engine);
			this.rememberSessionEngine(item.sessionId, item.engine);
		}
		this.options.send({
			type: "session_search_results",
			reqId,
			query: pending.query,
			ok: pending.anyOk || merged.length > 0,
			results: merged,
		});
	}

	private schedulePeerSessionsEmit(cwdKey: string, cwd: string): void {
		const existing = this.peerSessionTimers.get(cwdKey);
		if (existing) clearTimeout(existing.timer);
		const timer = setTimeout(() => {
			this.peerSessionTimers.delete(cwdKey);
			if (this.disposed) return;
			const activeCwd = this.getActiveSession()?.cwd;
			const activeKey = activeCwd ? normalizePathKey(activeCwd) : "";
			if (cwdKey !== activeKey && !this.requestedProjectPaths.has(cwdKey)) return;
			this.emitMergedSessions(cwdKey, cwd);
		}, 350);
		this.peerSessionTimers.set(cwdKey, { cwd, timer });
	}

	private isAgyDelegatedToAcp(): boolean {
		if (this.activeEngine === "agy") return false;
		const hidden = new Set(this.options.getHiddenEngines?.() ?? []);
		return hidden.has("agy") && !hidden.has("agy-acp");
	}

	private normalizeVisibleSessions(sessions: SessionSummary[]): SessionSummary[] {
		if (!this.isAgyDelegatedToAcp()) return sessions;
		// agy 被隐藏而 agy-acp 可用时，原生 agy-* 历史统一由 agy-acp 承接展示与打开，避免切到 agy-quick 等引擎后被前端隐藏或路由到已隐藏引擎
		const out: SessionSummary[] = [];
		const seenKeys = new Set<string>();
		// 先保留原本就是 agy-acp 的条目，再把剩余 agy 条目映射为 agy-acp（避免同一会话重复出现）
		const ordered = [...sessions].sort((a, b) => {
			const aScore = a.engine === "agy-acp" ? 0 : a.engine === "agy" ? 1 : 2;
			const bScore = b.engine === "agy-acp" ? 0 : b.engine === "agy" ? 1 : 2;
			return aScore - bScore;
		});
		for (const s of ordered) {
			const effEngine = s.engine === "agy" ? ("agy-acp" as EngineId) : s.engine;
			if (effEngine === "agy-acp") {
				const k = normalizeSessionKey(s.sessionId || s.path) || s.path;
				if (seenKeys.has(k)) continue;
				seenKeys.add(k);
			}
			out.push(s.engine === "agy" ? { ...s, engine: "agy-acp" } : s);
		}
		out.sort((a, b) => {
			if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
			return (b.modified ?? 0) - (a.modified ?? 0);
		});
		return out;
	}

	private emitMergedSessions(cwdKey: string, cwd?: string): void {
		const target = cwd ?? cwdKey;
		// 折叠跨引擎重复条目并优先当前活动引擎：行上的 engine 必须与客户端引擎一致，
		// 否则「当前」徽标永远不亮，点击还会触发一次不必要的跨引擎切换。
		const indexed = target
			? this.sessionIndex.listSessions(target, undefined, this.activeEngine)
			: { sessions: [], hasMore: false };
		const visibleSessions = this.normalizeVisibleSessions(indexed.sessions);
		for (const s of visibleSessions) {
			if (!s.engine) continue;
			this.rememberSessionEngine(normalizePathKey(s.path), s.engine);
			this.rememberSessionEngine(s.sessionId, s.engine);
		}
		this.options.send({
			type: "sessions",
			sessions: visibleSessions,
			...(cwd ? { cwd } : {}),
			...(indexed.hasMore ? { hasMore: true } : {}),
			...(typeof indexed.total === "number" ? { total: indexed.total } : {}),
		});
	}

	async switchActiveEngine(
		targetEngine: EngineId,
		opts?: {
			skipSnapshot?: boolean;
			handoff?: boolean;
			fromNewChat?: boolean;
			newChatCwd?: string;
			skipRestoreLastSession?: boolean;
		},
	): Promise<DispatchSession | null> {
		if (this.disposed) return null;
		const wasCliOverlay = this.cliOverlayActive;
		if (targetEngine === this.activeEngine) {
			this.cliOverlayActive = false;
			const cs = await this.ensureAttached(targetEngine);
			if (wasCliOverlay) {
				this.needsFullSnapshot.add(targetEngine);
				if (!opts?.skipSnapshot) {
					this.syncForegroundUnread(targetEngine);
					this.options.onAfterActiveAttach?.(targetEngine, cs);
				}
				this.emitMergedConversations();
			}
			return cs;
		}
		if (targetEngine !== "pi" && !this.attached.has(targetEngine)) {
			let probe = await this.options.probeEngine(targetEngine, false);
			if (!probe.installed) {
				probe = await this.options.probeEngine(targetEngine, true);
			}
			if (!probe.installed) {
				this.options.send({
					type: "notice",
					level: "warning",
					text: `引擎 ${targetEngine.toUpperCase()} 尚未安装（${probe.packageName ?? targetEngine}），请先安装后再使用`,
					textEn: `Engine ${targetEngine.toUpperCase()} (${probe.packageName ?? targetEngine}) is not installed; please install it first`,
				});
				return null;
			}
		}
		this.cliOverlayActive = false;
		const seq = ++this.switchSeq;
		const prevEngine = this.activeEngine;
		const handoffSource = opts?.handoff ? extractHandoffSource(this.attached.get(prevEngine)?.cs) : null;
		const handoffPrompt = handoffSource ? buildEngineHandoffPrompt(handoffSource.messages, prevEngine) : undefined;
		this.activeEngine = targetEngine;
		if (opts?.skipSnapshot) {
			this.needsFullSnapshot.delete(targetEngine);
		} else {
			this.needsFullSnapshot.add(targetEngine);
		}
		this.preparingSwitchEngines.set(targetEngine, seq);
		this.options.onEngineChanged(targetEngine);
		let cs: DispatchSession;
		try {
			cs = await this.ensureAttached(targetEngine);
			if (this.disposed || seq !== this.switchSeq) return null;
			if (handoffSource && handoffPrompt) {
				if (normalizePathKey(cs.cwd) !== normalizePathKey(handoffSource.cwd)) {
					await cs.setCwd(handoffSource.cwd);
				}
				await cs.newChat();
				if (this.disposed || seq !== this.switchSeq) return null;
				this.pendingHandoffs.set(targetEngine, handoffPrompt);
				this.options.send({
					type: "notice",
					level: "info",
					text: `已携带原对话上下文切换至 ${targetEngine.toUpperCase()}，下一条消息将自动续接`,
					textEn: `Switched to ${targetEngine.toUpperCase()} with conversation context; your next message will continue seamlessly`,
				});
			} else if (!handoffSource && opts?.fromNewChat) {
				// 从新建会话页面切换引擎：保持当前工作目录不变，并停留在新建会话页面
				if (opts.newChatCwd && normalizePathKey(cs.cwd) !== normalizePathKey(opts.newChatCwd)) {
					await cs.setCwd(opts.newChatCwd).catch(() => {});
					if (this.disposed || seq !== this.switchSeq) return null;
				}
				// 目标引擎当前活跃会话若已是同目录的空草稿（无消息、非流式），直接复用，省去重建 newChat() 与队列等待
				const activeId = cs.activeConversationId?.();
				const activeMsgs = activeId ? cs.getMessagesOfConversation?.(activeId) : undefined;
				const activeSummary = activeId
					? this.conversationsByEngine.get(targetEngine)?.conversations.find((c) => c.id === activeId)
					: undefined;
				const alreadyBlank =
					Boolean(activeId && Array.isArray(activeMsgs) && activeMsgs.length === 0) &&
					(!activeSummary || isBlankNewChatConv(activeSummary));
				if (!alreadyBlank) {
					await cs.newChat();
					if (this.disposed || seq !== this.switchSeq) return null;
				}
			} else if (!handoffSource && !opts?.skipRestoreLastSession && !opts?.skipSnapshot) {
				// 从非新建会话页面切换引擎：切到目标引擎上一次的非空会话（不包含新建会话）
				await this.restoreLastNonEmptySession(targetEngine, cs);
				if (this.disposed || seq !== this.switchSeq) return null;
			}
		} catch (err) {
			// 切引擎失败时回滚活动引擎状态，避免丢弃旧引擎帧导致前端永久卡死
			multiEngineLog.error("engine_switch_failed", {
				clientId: this.options.clientId,
				fromEngine: prevEngine,
				toEngine: targetEngine,
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			if (!this.disposed && seq === this.switchSeq) {
				this.activeEngine = prevEngine;
				this.needsFullSnapshot.delete(targetEngine);
				this.options.onEngineChanged(prevEngine);
			}
			const message = err instanceof Error ? err.message : String(err);
			this.options.send({
				type: "notice",
				level: "error",
				text: `切换引擎 ${targetEngine.toUpperCase()} 失败：${message}`,
				textEn: `Failed to switch to engine ${targetEngine.toUpperCase()}: ${message}`,
			});
			return null;
		} finally {
			if (this.preparingSwitchEngines.get(targetEngine) === seq) {
				this.preparingSwitchEngines.delete(targetEngine);
			}
		}
		this.options.send(this.options.buildReady(targetEngine));
		if (!opts?.skipSnapshot) {
			// 切引擎默认切到目标引擎的 activeId 会话：以前台身份重新同步一次已读状态，清除其未读红点
			this.syncForegroundUnread(targetEngine);
			this.options.onAfterActiveAttach?.(targetEngine, cs);
		} else {
			cs.pushSettings?.();
			cs.pushClaudePermission?.();
			void cs.listModels?.();
			void cs.listBgServers();
		}
		this.emitMergedConversations();
		if (opts?.fromNewChat && !opts?.handoff) this.options.onDefaultEngineSelected?.(targetEngine);
		return cs;
	}

	private syncForegroundUnread(engine: EngineId): void {
		const stored = this.conversationsByEngine.get(engine);
		if (!stored) return;
		this.options.sessionIndex?.syncEngineConversations(
			engine,
			stored.conversations,
			stored.activeId,
			true,
			this.options.clientId,
		);
	}

	/**
	 * 非新建会话页面切换引擎时，若目标引擎当前停在空白新建会话或无激活会话，
	 * 自动切回该引擎上一次的非空会话（优先内存运行态，其次统一会话索引中的最近历史）。
	 */
	private async restoreLastNonEmptySession(engine: EngineId, cs: DispatchSession): Promise<void> {
		const stored = this.conversationsByEngine.get(engine);
		if (stored) {
			const activeConv = stored.conversations.find((c) => c.id === stored.activeId);
			if (activeConv && !activeConv.isSubagent && !isBlankNewChatConv(activeConv)) {
				return;
			}
			const nonEmpty = stored.conversations.filter((c) => !c.isSubagent && !isBlankNewChatConv(c));
			if (nonEmpty.length > 0) {
				const lastId = this.lastNonEmptyConvIdByEngine.get(engine);
				const preferred = lastId ? nonEmpty.find((c) => c.id === lastId) : undefined;
				const target = preferred ?? [...nonEmpty].sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0))[0];
				if (target) {
					await cs.switchConversation(target.id).catch(() => {});
					return;
				}
			}
		} else {
			const csActiveId = cs.activeConversationId?.();
			const csMsgs = csActiveId ? cs.getMessagesOfConversation?.(csActiveId) : undefined;
			if (csActiveId && Array.isArray(csMsgs) && csMsgs.length > 0) {
				return;
			}
		}
		const latestHistory = this.options.sessionIndex?.getLatestSessionForEngine(engine);
		if (latestHistory) {
			await cs.switchSession(latestHistory.path, latestHistory.sessionId).catch(() => {});
		}
	}

	/**
	 * 记录会话身份 → 引擎归属，冲突时以当前活动引擎为准。
	 *
	 * agy / agy-acp / agy-quick 共用同一会话目录，同一身份会被多个引擎上报；
	 * 归属落到兄弟引擎时，点击只带 path 的入口（如全局搜索）会解析成跨引擎切换。
	 */
	private rememberSessionEngine(key: string | undefined, engine: EngineId): void {
		if (!key) return;
		const prev = this.sessionEngineMap.get(key);
		if (prev && prev !== engine && engine !== this.activeEngine) return;
		this.sessionEngineMap.set(key, engine);
	}

	resolveSessionEngine(path: string, sessionId?: string, explicit?: unknown): EngineId | undefined {
		const mapAgy = (eng: EngineId | undefined): EngineId | undefined =>
			eng === "agy" && this.isAgyDelegatedToAcp() ? "agy-acp" : eng;
		if (isNativeCliEngineId(explicit)) return mapAgy(explicit);
		const byPath = this.sessionEngineMap.get(normalizePathKey(path));
		if (byPath) return mapAgy(byPath);
		if (sessionId) {
			const byId = this.sessionEngineMap.get(sessionId);
			if (byId) return mapAgy(byId);
		}
		return mapAgy(this.options.sessionIndex?.resolveEngine(path, sessionId));
	}

	resolveConversationEngine(id: string, explicit?: unknown): EngineId | undefined {
		const mapAgy = (eng: EngineId | undefined): EngineId | undefined =>
			eng === "agy" && this.isAgyDelegatedToAcp() ? "agy-acp" : eng;
		if (isNativeCliEngineId(explicit)) return mapAgy(explicit);
		return mapAgy(this.convEngineMap.get(id));
	}

	private enqueueRoute<T>(run: () => Promise<T>): Promise<T> {
		const next = this.routeTail.then(run, run);
		this.routeTail = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/**
	 * 拦截并路由与跨引擎相关联的客户端消息：
	 * - 返回 `handled: true` 表示已在此完成全部处理；
	 * - 返回 `handled: false, targetCs` 表示需要继续走标准的 `dispatchClientMessage(msg, targetCs)`。
	 */
	async routeMessage(msg: ClientMessage): Promise<{
		handled: boolean;
		targetCs?: DispatchSession;
		targetService?: EngineService;
		rewrittenMsg?: ClientMessage;
	}> {
		if (isConcurrentHostCommand(msg.type)) {
			return this.routeMessageInner(msg);
		}
		return this.enqueueRoute(() => this.routeMessageInner(msg));
	}

	/** 统一清理用户主动打开/附着会话时的服务端未读（兼容 peer: / peerfile: 前缀并反查会话键）。 */
	private clearUnreadForTarget(target: { conversationId?: string; sessionFile?: string; sessionId?: string }): void {
		const keys: string[] = [];
		let convId = String(target.conversationId ?? "").trim();
		let sessionFile = String(target.sessionFile ?? "").trim();
		let sessionId = String(target.sessionId ?? "").trim();
		if (convId.startsWith("peer:")) {
			const rest = convId.slice("peer:".length);
			const sep = rest.lastIndexOf(":");
			if (sep > 0) convId = rest.slice(sep + 1).trim();
		}
		if (!sessionFile && sessionId.startsWith("peerfile:")) {
			sessionFile = sessionId.slice("peerfile:".length).trim();
			sessionId = "";
		}
		if (convId) {
			keys.push(convId);
			for (const entry of this.conversationsByEngine.values()) {
				const conv = entry.conversations.find((c) => c.id === convId);
				if (conv) {
					if (conv.sessionFile) keys.push(conv.sessionFile);
					if (conv.sessionId) keys.push(conv.sessionId);
					break;
				}
			}
		}
		if (sessionFile) keys.push(sessionFile);
		if (sessionId) keys.push(sessionId);
		if (keys.length > 0) this.options.sessionIndex?.markUnreadKeys([...new Set(keys)], false);
	}

	private async routeMessageInner(msg: ClientMessage): Promise<{
		handled: boolean;
		targetCs?: DispatchSession;
		targetService?: EngineService;
		rewrittenMsg?: ClientMessage;
	}> {
		if (this.disposed) return { handled: true };
		const withService = (engine: EngineId, cs: DispatchSession, rewrittenMsg?: ClientMessage) => ({
			handled: false,
			targetCs: cs,
			targetService: this.attached.get(engine)?.service,
			...(rewrittenMsg ? { rewrittenMsg } : {}),
		});
		const effectiveEngine: EngineId = this.cliOverlayActive ? "pi" : this.activeEngine;
		if (msg.type === "prompt") {
			const cs = await this.ensureAttached(effectiveEngine);
			const handoff = !this.cliOverlayActive ? this.pendingHandoffs.get(this.activeEngine) : undefined;
			if (handoff) {
				this.pendingHandoffs.delete(this.activeEngine);
				return withService(effectiveEngine, cs, {
					...msg,
					text: `${handoff}\n\n${msg.text}`,
				});
			}
			return withService(effectiveEngine, cs);
		}
		if (
			msg.type === "new_chat" ||
			msg.type === "new_cli_chat" ||
			msg.type === "switch_conversation" ||
			msg.type === "switch_session" ||
			msg.type === "open_shared_conversation" ||
			msg.type === "attach_conversation"
		) {
			this.pendingHandoffs.delete(this.activeEngine);
			this.pendingSessionTarget = null;
		}
		if (msg.type === "new_chat") {
			const targetEngine = isNativeCliEngineId(msg.engine)
				? msg.engine
				: (this.options.getDefaultEngine?.() ?? this.activeEngine);
			const cs = await this.switchActiveEngine(targetEngine, { skipSnapshot: true });
			return cs ? withService(targetEngine, cs) : { handled: true };
		}
		if (msg.type === "new_cli_chat") {
			this.cliOverlayActive = true;
			const cs = await this.ensureAttached("pi");
			this.emitMergedConversations();
			return withService("pi", cs);
		}
		if (msg.type === "switch_conversation") {
			this.clearUnreadForTarget({ conversationId: msg.id });
			if (this.nativeCliConvIds.has(msg.id)) {
				this.cliOverlayActive = true;
				const cs = await this.ensureAttached("pi");
				this.emitMergedConversations();
				return withService("pi", cs);
			}
			const targetEngine = this.resolveConversationEngine(msg.id, msg.engine);
			if (targetEngine && targetEngine !== this.activeEngine) {
				const cs = await this.switchActiveEngine(targetEngine, { skipSnapshot: true });
				return cs ? withService(targetEngine, cs) : { handled: true };
			}
			const wasCliOverlay = this.cliOverlayActive;
			this.cliOverlayActive = false;
			const cs = await this.ensureAttached(this.activeEngine);
			if (wasCliOverlay) this.emitMergedConversations();
			return withService(this.activeEngine, cs);
		}
		if (msg.type === "switch_session") {
			this.clearUnreadForTarget({ sessionFile: msg.path, sessionId: msg.sessionId });
			const pathKey = normalizePathKey(msg.path);
			const isCliSession =
				(pathKey && this.nativeCliSessionKeys.has(pathKey)) ||
				Boolean(msg.sessionId && this.nativeCliSessionKeys.has(msg.sessionId));
			if (isCliSession) {
				this.cliOverlayActive = true;
				const cs = await this.ensureAttached("pi");
				this.emitMergedConversations();
				return withService("pi", cs);
			}
			const targetEngine = this.resolveSessionEngine(msg.path, msg.sessionId, msg.engine);
			if (targetEngine && targetEngine !== this.activeEngine) {
				const cs = await this.switchActiveEngine(targetEngine, { skipSnapshot: true });
				if (cs) {
					this.pendingSessionTarget = {
						engine: targetEngine,
						pathKey: normalizePathKey(msg.path),
						sessionId: msg.sessionId?.trim() ?? "",
						setAt: Date.now(),
					};
				}
				return cs ? withService(targetEngine, cs) : { handled: true };
			}
			const wasCliOverlay = this.cliOverlayActive;
			this.cliOverlayActive = false;
			const cs = await this.ensureAttached(this.activeEngine);
			if (wasCliOverlay) this.emitMergedConversations();
			return withService(this.activeEngine, cs);
		}
		if (msg.type === "open_shared_conversation") {
			this.clearUnreadForTarget({ conversationId: msg.id });
			// 旧共享会话入口同样走跳引擎探测，不再写死 pi（命中后先切引擎并推送 ready/设置/模型）
			const targetEngine = this.resolveAttachTargetEngine({ conversationId: msg.id });
			const cs =
				this.activeEngine !== targetEngine || this.cliOverlayActive
					? await this.switchActiveEngine(targetEngine, { skipSnapshot: true })
					: await this.ensureAttached(targetEngine);
			return cs ? withService(targetEngine, cs) : { handled: true };
		}
		if (msg.type === "attach_conversation") {
			this.clearUnreadForTarget({
				conversationId: msg.conversationId,
				sessionFile: msg.sessionFile,
				sessionId: msg.sessionId,
			});
			const targetEngine = this.resolveAttachTargetEngine({
				conversationId: msg.conversationId,
				sessionFile: msg.sessionFile,
				sessionId: msg.sessionId,
				engine: msg.engine,
			});
			const cs =
				this.activeEngine !== targetEngine || this.cliOverlayActive
					? await this.switchActiveEngine(targetEngine, { skipSnapshot: true })
					: await this.ensureAttached(targetEngine);
			return cs ? withService(targetEngine, cs) : { handled: true };
		}
		if (msg.type === "set_room_mode") {
			// 按 roomId 定位持有该 Room 的引擎（不改活动引擎），确保 Universal / pi 等引擎都能正确路由
			const targetEngine =
				this.resolveConversationEngine(msg.roomId) ??
				this.probeRoomEngine({ conversationId: msg.roomId, roomId: msg.roomId }) ??
				this.activeEngine;
			if (targetEngine !== this.activeEngine && this.attached.has(targetEngine)) {
				const cs = await this.ensureAttached(targetEngine);
				return withService(targetEngine, cs);
			}
			const cs = await this.ensureAttached(this.activeEngine);
			return withService(this.activeEngine, cs);
		}
		if (msg.type === "take_over_conversation") {
			// 过户仅由 pi 引擎持有；当前处于其他引擎（如 agy-acp）时先切回 pi 并挂载客户端，避免静默无反应
			const targetEngine = this.resolveConversationEngine(msg.id) ?? "pi";
			if (targetEngine !== this.activeEngine) {
				const cs = await this.switchActiveEngine(targetEngine, { skipSnapshot: true });
				return cs ? withService(targetEngine, cs) : { handled: true };
			}
			const cs = await this.ensureAttached(targetEngine);
			return withService(targetEngine, cs);
		}
		if (msg.type === "dismiss_conversation" || msg.type === "rename_conversation" || msg.type === "pin_conversation") {
			const explicit = msg.type === "dismiss_conversation" ? msg.engine : undefined;
			const owner =
				(explicit && isNativeCliEngineId(explicit) ? explicit : undefined) ?? this.convEngineMap.get(msg.id);
			if (owner && owner !== this.activeEngine) {
				const cs = await this.ensureAttached(owner);
				return withService(owner, cs);
			}
		}
		if (msg.type === "mark_session_read") {
			this.options.sessionIndex?.markUnreadKeys(msg.keys, false);
			return { handled: true };
		}
		if (msg.type === "delete_session" || msg.type === "rename_session" || msg.type === "pin_session") {
			const explicitEngine = msg.type === "delete_session" ? msg.engine : undefined;
			const owner = this.resolveSessionEngine(msg.path, undefined, explicitEngine);
			if (msg.type === "delete_session") {
				if (msg.force) {
					const targetEngine = owner ?? this.activeEngine;
					const cs = await this.ensureAttached(targetEngine);
					await deleteSessionWithLifecycle({
						path: msg.path,
						cwd: msg.cwd,
						engine: targetEngine,
						force: true,
						cs,
						sessionIndex: this.sessionIndex,
					});
					return { handled: true };
				}
				const running = this.sessionIndex.findRunningConversation(msg.path, owner);
				if (!running?.conv.isStreaming) {
					this.sessionIndex.removeSession(msg.path, owner);
				}
			} else if (msg.type === "rename_session") {
				this.sessionIndex.renameSession(msg.path, msg.name, owner);
			} else if (msg.type === "pin_session") {
				this.sessionIndex.pinSession(msg.path, msg.pinned, owner);
			}
			if (owner && owner !== this.activeEngine) {
				const cs = await this.ensureAttached(owner);
				return withService(owner, cs);
			}
		}
		if (msg.type === "list_sessions") {
			if (msg.path) this.requestedProjectPaths.add(msg.path);
			const activeCs = await this.ensureAttached(this.activeEngine);
			const targetCwd = msg.path || activeCs.cwd;
			const refreshOpts = msg.force ? { force: true } : undefined;
			if (!msg.force && targetCwd) {
				// 与 emitMergedSessions 保持一致，不按 msg.limit 截断缓存快推，避免先缩后涨的列表跳动
				const indexed = this.sessionIndex.listSessions(targetCwd, undefined, this.activeEngine);
				const visibleSessions = this.normalizeVisibleSessions(indexed.sessions);
				if (visibleSessions.length > 0) {
					this.options.send({
						type: "sessions",
						sessions: visibleSessions,
						cwd: targetCwd,
						...(indexed.hasMore ? { hasMore: true } : {}),
						...(typeof indexed.total === "number" ? { total: indexed.total } : {}),
					});
				}
			}
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			const targets = Array.from(this.attached.values())
				.map((a) => a.cs)
				.filter((c): c is DispatchSession => Boolean(c));
			await Promise.all(
				targets.map(async (cs) => {
					if (typeof msg.limit === "number") cs.setSessionListLimit?.(targetCwd || cs.cwd, msg.limit);
					if (targetCwd && normalizePathKey(targetCwd) !== normalizePathKey(cs.cwd)) {
						await cs.pushSessionsForCwd?.(targetCwd, refreshOpts);
					} else {
						await cs.refreshSessions(refreshOpts);
					}
					// 强制刷新时顺带刷新外部运行中对话列表（elsewhere），让新拉起的委派/后台会话立即可见
					if (msg.force) {
						(cs as { refreshExternalRunning?: () => void }).refreshExternalRunning?.();
					}
				}),
			);
			if (targets.length === 0) await activeCs.refreshSessions(refreshOpts);
			if (msg.force) this.emitMergedConversations();
			return { handled: true };
		}
		if (msg.type === "search_sessions") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			await this.ensureAttached(this.activeEngine);
			const searchable = Array.from(this.attached.values()).filter((entry) => entry.cs?.searchSessions);
			if (searchable.length === 0) {
				const fallback = this.options.sessionIndex?.searchSessions(msg.query, undefined, this.activeEngine) ?? [];
				this.options.send({
					type: "session_search_results",
					reqId: msg.reqId,
					query: msg.query,
					ok: true,
					results: fallback,
				});
				return { handled: true };
			}
			const prev = this.pendingSearches.get(msg.reqId);
			if (prev) clearTimeout(prev.timer);
			const timer = setTimeout(() => this.flushPendingSearch(msg.reqId), 3000);
			this.pendingSearches.set(msg.reqId, {
				reqId: msg.reqId,
				query: msg.query,
				expected: new Set(searchable.map((e) => e.engine)),
				received: new Set(),
				results: [],
				anyOk: false,
				timer,
			});
			for (const entry of searchable) {
				void entry.cs!.searchSessions(msg.query, msg.reqId).catch(() => {
					const pending = this.pendingSearches.get(msg.reqId);
					if (!pending) return;
					pending.received.add(entry.engine);
					if (pending.received.size >= pending.expected.size) {
						this.flushPendingSearch(msg.reqId);
					}
				});
			}
			return { handled: true };
		}
		if (msg.type === "set_cwd") {
			const activeCs = await this.ensureAttached(effectiveEngine);
			return withService(effectiveEngine, activeCs);
		}
		if (msg.type === "list_projects") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			this.projectsByEngine.clear();
			this.lastMergedProjectsDigest = "";
			const activeCs = await this.ensureAttached(this.activeEngine);
			for (const entry of this.attached.values()) {
				if (entry.engine !== this.activeEngine && entry.cs) {
					void entry.cs.pushProjects().catch(() => {});
				}
			}
			return { handled: false, targetCs: activeCs };
		}
		if (msg.type === "remove_project") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			const targetKey = normalizePathKey(msg.path);
			for (const [eng, list] of this.projectsByEngine) {
				this.projectsByEngine.set(
					eng,
					list.filter((p) => normalizePathKey(p.path) !== targetKey),
				);
			}
			this.lastMergedProjectsDigest = "";
			this.emitMergedProjects();
			const activeCs = await this.ensureAttached(this.activeEngine);
			for (const entry of this.attached.values()) {
				if (entry.engine !== this.activeEngine && entry.cs) {
					void entry.cs.removeProject(msg.path).catch(() => {});
				}
			}
			return { handled: false, targetCs: activeCs };
		}
		return withService(effectiveEngine, await this.ensureAttached(effectiveEngine));
	}

	dispose(): void {
		this.disposed = true;
		this.unsubscribeRunningPeer?.();
		this.unsubscribeSessionsChanged?.();
		for (const pending of this.peerSessionTimers.values()) {
			clearTimeout(pending.timer);
		}
		this.peerSessionTimers.clear();
		// WS 断线只清理本连接的查看态；运行态快照保留到引擎会话真正销毁时再清理，
		// 确保客户端掉线后后台仍在跑的回合完成时能正常触发 finished 与服务端未读标记。
		this.options.sessionIndex?.clearClientActiveKeys(this.options.clientId);
		for (const entry of this.attached.values()) {
			try {
				entry.service.detach(this.options.clientId, entry.sink);
			} catch {}
		}
		this.attached.clear();
		this.conversationsByEngine.clear();
		this.projectsByEngine.clear();
		this.convEngineMap.clear();
		this.sessionEngineMap.clear();
		this.requestedProjectPaths.clear();
		for (const pending of this.pendingSearches.values()) {
			clearTimeout(pending.timer);
		}
		this.pendingSearches.clear();
		this.pendingHandoffs.clear();
		this.lastNonEmptyConvIdByEngine.clear();
		this.lastMergedConversationsDigest = null;
		this.lastMergedProjectsDigest = null;
	}
}
