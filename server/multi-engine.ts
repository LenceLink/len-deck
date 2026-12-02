import { isNativeCliEngineId } from "./engine-catalog.js";
import { buildEngineHandoffPrompt, extractHandoffSource } from "./engine-handoff.js";
import type { DispatchSession, EngineService } from "./engine-service.js";
import { deleteSessionWithLifecycle } from "./session-lifecycle.js";
import type { UnifiedSessionIndex } from "./unified-sessions.js";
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

function normalizePathKey(p: string | undefined): string {
	if (!p) return "";
	return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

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

interface StoredSessions {
	engine: EngineId;
	cwdKey: string;
	cwd?: string;
	sessions: SessionSummary[];
	hasMore?: boolean;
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
	private readonly sessionsByKey = new Map<string, StoredSessions>();
	private readonly convEngineMap = new Map<string, EngineId>();
	private readonly sessionEngineMap = new Map<string, EngineId>();
	private readonly needsFullSnapshot = new Set<EngineId>();
	private readonly nativeCliConvIds = new Set<string>();
	private readonly nativeCliSessionKeys = new Set<string>();
	private readonly requestedProjectPaths = new Set<string>();
	private readonly pendingSearches = new Map<number, PendingSearch>();
	private readonly pendingHandoffs = new Map<EngineId, string>();
	private lastMergedConversationsDigest: string | null = null;
	private lastMergedProjectsDigest: string | null = null;
	private routeTail: Promise<void> = Promise.resolve();

	constructor(private readonly options: MultiEngineBrokerOptions) {
		this.activeEngine = options.initialEngine;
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
				// agy 与 agy-acp 共用同一会话目录；仅按当前活动分支挂载，避免后台重复扫描同一份历史与对话
				if (this.activeEngine === "agy-acp" && e === "agy") return false;
				if (this.activeEngine !== "agy-acp" && e === "agy-acp") return false;
				return true;
			})
			// agy-quick 独立路径但非编码主路径，放队列末尾预挂载，优先保证主力引擎即时热切换
			.sort((a, b) => (a === "agy-quick" ? 1 : b === "agy-quick" ? -1 : 0));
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
					const key = normalizePathKey(cwd);
					if (!key || seenCwdKeys.has(key)) return;
					seenCwdKeys.add(key);
					void cs.pushSessionsForCwd?.(cwd!);
				};
				pushCwdOnce(activeCwd);
				for (const reqPath of this.requestedProjectPaths) {
					pushCwdOnce(reqPath);
				}
			} catch {}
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
			readyPromise: service.attach(this.options.clientId, sink, this.options.sendShared).then((cs) => {
				if (this.disposed) {
					try {
						service.detach(this.options.clientId, sink);
					} catch {}
					return cs;
				}
				entry.cs = cs;
				return cs;
			}),
		};
		this.attached.set(engine, entry);
		return entry.readyPromise;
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
			this.conversationsByEngine.set(engine, {
				conversations: tagged,
				activeId: msg.activeId,
				...(msg.elsewhere ? { elsewhere: msg.elsewhere } : {}),
			});
			const isForeground = (this.cliOverlayActive ? "pi" : this.activeEngine) === engine;
			this.options.sessionIndex?.syncEngineConversations(engine, tagged, msg.activeId, isForeground, this.options.clientId);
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
			const cwdKey = normalizePathKey(rawCwd);
			const key = `${engine}:${cwdKey}`;
			if (engine !== this.activeEngine && msg.sessions.length === 0 && !this.sessionsByKey.has(key)) {
				return;
			}
			const tagged: SessionSummary[] = msg.sessions.map((s) => ({ ...s, engine }));
			this.options.sessionIndex?.syncEngineSessions(engine, rawCwd, tagged);
			this.sessionsByKey.set(key, {
				engine,
				cwdKey,
				...(rawCwd ? { cwd: rawCwd } : {}),
				sessions: tagged,
				...(msg.hasMore ? { hasMore: true } : {}),
			});
			for (const s of tagged) {
				const pathKey = normalizePathKey(s.path);
				if (pathKey) this.sessionEngineMap.set(pathKey, engine);
				if (s.sessionId) this.sessionEngineMap.set(s.sessionId, engine);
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
			if (msg.type === "snapshot") {
				this.needsFullSnapshot.delete(engine);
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

	private emitMergedConversations(): void {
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
		const byPath = new Map<string, ProjectSummary>();
		const mergeList = (list: ProjectSummary[]) => {
			for (const p of list) {
				const key = normalizePathKey(p.path);
				if (!key) continue;
				const prev = byPath.get(key);
				if (!prev) {
					byPath.set(key, p);
				} else {
					byPath.set(key, {
						path: prev.path || p.path,
						lastUsed: Math.max(prev.lastUsed ?? 0, p.lastUsed ?? 0),
						...(prev.sandbox || p.sandbox ? { sandbox: prev.sandbox ?? p.sandbox } : {}),
					});
				}
			}
		};
		for (const list of this.projectsByEngine.values()) {
			mergeList(list);
		}
		const merged = Array.from(byPath.values()).sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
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

		const deduped = new Map<string, SessionSearchResult>();
		const pushResult = (item: SessionSearchResult) => {
			const eng = item.engine ?? this.activeEngine;
			const key = `${eng}:${normalizePathKey(item.path) || item.sessionId || item.path}`;
			const prev = deduped.get(key);
			if (!prev || (item.anchors.length > 0 && prev.anchors.length === 0)) {
				deduped.set(key, { ...item, engine: eng });
			}
		};
		for (const r of pending.results) pushResult(r);
		if (this.options.sessionIndex) {
			for (const r of this.options.sessionIndex.searchSessions(pending.query)) {
				pushResult(r);
			}
		}
		const merged = Array.from(deduped.values()).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
		for (const item of merged) {
			if (!item.engine) continue;
			const pathKey = normalizePathKey(item.path);
			if (pathKey) this.sessionEngineMap.set(pathKey, item.engine);
			if (item.sessionId) this.sessionEngineMap.set(item.sessionId, item.engine);
		}
		this.options.send({
			type: "session_search_results",
			reqId,
			query: pending.query,
			ok: pending.anyOk || merged.length > 0,
			results: merged,
		});
	}

	private emitMergedSessions(cwdKey: string, cwd?: string): void {
		const merged: SessionSummary[] = [];
		const seenEngines = new Set<EngineId>();
		let hasMore = false;
		let resolvedCwd = cwd;
		for (const entry of this.sessionsByKey.values()) {
			if (entry.cwdKey !== cwdKey) continue;
			if (!resolvedCwd && entry.cwd) resolvedCwd = entry.cwd;
			if (entry.hasMore) hasMore = true;
			seenEngines.add(entry.engine);
			merged.push(...entry.sessions);
		}
		// 补充 UnifiedSessionIndex 中尚未在当前会话生命周期推过帧的其他引擎历史，避免首屏“暂无历史会话”
		const indexedTarget = resolvedCwd ?? cwdKey;
		if (indexedTarget && this.options.sessionIndex) {
			const indexed = this.options.sessionIndex.listSessions(indexedTarget);
			if (indexed.hasMore) hasMore = true;
			for (const s of indexed.sessions) {
				if (!s.engine || seenEngines.has(s.engine)) continue;
				const pathKey = normalizePathKey(s.path);
				if (pathKey && !this.sessionEngineMap.has(pathKey)) this.sessionEngineMap.set(pathKey, s.engine);
				if (s.sessionId && !this.sessionEngineMap.has(s.sessionId)) this.sessionEngineMap.set(s.sessionId, s.engine);
				merged.push(s);
			}
		}
		merged.sort((a, b) => {
			if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
			return (b.modified ?? 0) - (a.modified ?? 0);
		});
		this.options.send({
			type: "sessions",
			sessions: merged,
			...(resolvedCwd ? { cwd: resolvedCwd } : {}),
			...(hasMore ? { hasMore: true } : {}),
		});
	}

	async switchActiveEngine(
		targetEngine: EngineId,
		opts?: { skipSnapshot?: boolean; handoff?: boolean },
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
		this.needsFullSnapshot.add(targetEngine);
		this.options.onEngineChanged(targetEngine);
		const cs = await this.ensureAttached(targetEngine);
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
		}
		this.emitMergedConversations();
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

	resolveSessionEngine(path: string, sessionId?: string, explicit?: unknown): EngineId | undefined {
		if (isNativeCliEngineId(explicit)) return explicit;
		const byPath = this.sessionEngineMap.get(normalizePathKey(path));
		if (byPath) return byPath;
		if (sessionId) {
			const byId = this.sessionEngineMap.get(sessionId);
			if (byId) return byId;
		}
		return this.options.sessionIndex?.resolveEngine(path, sessionId);
	}

	resolveConversationEngine(id: string, explicit?: unknown): EngineId | undefined {
		if (isNativeCliEngineId(explicit)) return explicit;
		return this.convEngineMap.get(id);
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
		if (msg.type === "list_sessions" || msg.type === "search_sessions") {
			return this.routeMessageInner(msg);
		}
		return this.enqueueRoute(() => this.routeMessageInner(msg));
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
			msg.type === "switch_session"
		) {
			this.pendingHandoffs.delete(this.activeEngine);
		}
		if (msg.type === "new_chat") {
			const targetEngine = isNativeCliEngineId(msg.engine) ? msg.engine : this.activeEngine;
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
			const keys: string[] = [msg.id];
			for (const entry of this.conversationsByEngine.values()) {
				const conv = entry.conversations.find((c) => c.id === msg.id);
				if (conv) {
					if (conv.sessionFile) keys.push(conv.sessionFile);
					if (conv.sessionId) keys.push(conv.sessionId);
					break;
				}
			}
			this.options.sessionIndex?.markUnreadKeys(keys, false);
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
			this.options.sessionIndex?.markUnreadKeys(
				[msg.path, ...(msg.sessionId ? [msg.sessionId] : [])],
				false,
			);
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
				return cs ? withService(targetEngine, cs) : { handled: true };
			}
			const wasCliOverlay = this.cliOverlayActive;
			this.cliOverlayActive = false;
			const cs = await this.ensureAttached(this.activeEngine);
			if (wasCliOverlay) this.emitMergedConversations();
			return withService(this.activeEngine, cs);
		}
		if (msg.type === "dismiss_conversation" || msg.type === "rename_conversation" || msg.type === "pin_conversation") {
			const explicit = msg.type === "dismiss_conversation" ? msg.engine : undefined;
			const owner = (explicit && isNativeCliEngineId(explicit) ? explicit : undefined) ?? this.convEngineMap.get(msg.id);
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
				const pruneSessionsCache = () => {
					const pathKey = normalizePathKey(msg.path);
					if (!pathKey) return;
					for (const [k, entry] of this.sessionsByKey) {
						if (owner && entry.engine !== owner) continue;
						const filtered = entry.sessions.filter((s) => normalizePathKey(s.path) !== pathKey);
						if (filtered.length !== entry.sessions.length) {
							this.sessionsByKey.set(k, { ...entry, sessions: filtered });
						}
					}
				};
				if (msg.force) {
					const targetEngine = owner ?? this.activeEngine;
					const cs = await this.ensureAttached(targetEngine);
					await deleteSessionWithLifecycle({
						path: msg.path,
						engine: targetEngine,
						force: true,
						cs,
						sessionIndex: this.options.sessionIndex,
					});
					pruneSessionsCache();
					return { handled: true };
				}
				const running = this.options.sessionIndex?.findRunningConversation(msg.path, owner);
				if (!running?.conv.isStreaming) {
					this.options.sessionIndex?.removeSession(msg.path, owner);
					pruneSessionsCache();
				}
			} else if (msg.type === "rename_session") {
				this.options.sessionIndex?.renameSession(msg.path, msg.name, owner);
			} else if (msg.type === "pin_session") {
				this.options.sessionIndex?.pinSession(msg.path, msg.pinned, owner);
			}
			if (owner && owner !== this.activeEngine) {
				const cs = await this.ensureAttached(owner);
				return withService(owner, cs);
			}
		}
		if (msg.type === "list_sessions") {
			if (msg.path) this.requestedProjectPaths.add(msg.path);
			const activeCs = await this.ensureAttached(this.activeEngine);
			const targetCwd = msg.path ?? activeCs.cwd;
			if (this.options.sessionIndex && targetCwd) {
				const cwdKey = normalizePathKey(targetCwd);
				let hasCached = false;
				for (const entry of this.sessionsByKey.values()) {
					if (entry.cwdKey === cwdKey) {
						hasCached = true;
						break;
					}
				}
				if (!hasCached) {
					const indexed = this.options.sessionIndex.listSessions(targetCwd, msg.limit);
					if (indexed.sessions.length > 0) {
						this.options.send({
							type: "sessions",
							sessions: indexed.sessions,
							cwd: targetCwd,
							...(indexed.hasMore ? { hasMore: true } : {}),
						});
					}
				}
			}
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			const targets = Array.from(this.attached.values())
				.map((a) => a.cs)
				.filter((c): c is DispatchSession => Boolean(c));
			await Promise.all(
				targets.map(async (cs) => {
					if (typeof msg.limit === "number") cs.setSessionListLimit?.(msg.path ?? cs.cwd, msg.limit);
					if (msg.path && normalizePathKey(msg.path) !== normalizePathKey(cs.cwd)) {
						await cs.pushSessionsForCwd?.(msg.path);
					} else {
						await cs.refreshSessions();
					}
				}),
			);
			if (targets.length === 0) await activeCs.refreshSessions();
			return { handled: true };
		}
		if (msg.type === "search_sessions") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			await this.ensureAttached(this.activeEngine);
			const searchable = Array.from(this.attached.values()).filter((entry) => entry.cs?.searchSessions);
			if (searchable.length === 0) {
				const fallback = this.options.sessionIndex?.searchSessions(msg.query) ?? [];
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
		if (msg.type === "remove_project") {
			if (this.bgMountPromise) await this.bgMountPromise.catch(() => {});
			const targetKey = normalizePathKey(msg.path);
			for (const [eng, list] of this.projectsByEngine) {
				this.projectsByEngine.set(
					eng,
					list.filter((p) => normalizePathKey(p.path) !== targetKey),
				);
			}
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
		this.options.sessionIndex?.clearClientActiveKeys(this.options.clientId);
		for (const entry of this.attached.values()) {
			try {
				entry.service.detach(this.options.clientId, entry.sink);
			} catch {}
		}
		this.attached.clear();
		this.conversationsByEngine.clear();
		this.projectsByEngine.clear();
		this.sessionsByKey.clear();
		this.convEngineMap.clear();
		this.sessionEngineMap.clear();
		this.requestedProjectPaths.clear();
		for (const pending of this.pendingSearches.values()) {
			clearTimeout(pending.timer);
		}
		this.pendingSearches.clear();
		this.pendingHandoffs.clear();
		this.lastMergedConversationsDigest = null;
		this.lastMergedProjectsDigest = null;
	}
}
