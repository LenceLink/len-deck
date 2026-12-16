import { existsSync } from "node:fs";
import type { EngineService, DispatchSession } from "../engine-service.js";
import type {
	ServerMessage,
	UiServiceInfo,
	AgentEngineCapabilities,
	BgServer,
	ConversationSummary,
} from "../protocol.js";
import { normalizePathKey, type ClientStateStore } from "../client-state.js";
import { RESTART_RESUME_PROMPT, runEngineInterruptedResume } from "../domains/restart-resume.js";
import type { PluginCommandDef } from "../plugins.js";
import { UniversalSessionStore } from "./session-store.js";
import { UniversalSession } from "./universal-session.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalConversation } from "./universal-types.js";
import { MockAgentDriver } from "./drivers/mock-driver.js";
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import { getAppVersion } from "../pkg-info.js";

export type DriverFactory = (cwd: string) => BaseAgentDriver;

export class UniversalAgentService implements EngineService {
	private readonly cwd: string;
	private readonly dataDir: string;
	private readonly store: UniversalSessionStore;
	private readonly stateStore?: ClientStateStore;
	private readonly driverFactory: DriverFactory;
	readonly sessions = new Map<string, UniversalSession>();
	private readonly pending = new Map<string, Promise<UniversalSession>>();
	private readonly agentDir?: string;
	private readonly engine: string;

	private quiesced = false;
	private quiescedSince?: number;
	private socketCount = 0;

	pluginCommandsProvider?: () => PluginCommandDef[];
	onQuit?: () => boolean;
	onEngineConversations?: ((clientId: string, conversations: ConversationSummary[]) => void) | undefined;
	onEngineClientDisposed?: ((clientId: string) => void) | undefined;
	/** 获取同底层 CLI 兄弟引擎实例上的活跃后台任务（如 agy / agy-acp / agy-quick 互查） */
	siblingBgTasksProvider?: () => BgServer[];
	/** 本实例内后台任务变化时触发，用于通知同族兄弟引擎同步刷新面板 */
	onBgTasksChanged?: () => void;

	constructor(opts: {
		cwd: string;
		dataDir: string;
		agentDir?: string;
		stateStore?: ClientStateStore;
		driverFactory?: DriverFactory;
		engine?: string;
	}) {
		this.cwd = opts.cwd;
		this.dataDir = opts.dataDir;
		this.agentDir = opts.agentDir;
		this.engine = opts.engine ?? "claude";
		this.store = new UniversalSessionStore(opts.dataDir, this.engine);
		this.stateStore = opts.stateStore;
		this.driverFactory = opts.driverFactory ?? ((cwd: string) => new MockAgentDriver(cwd));
	}

	async attach(clientId: string, send: (msg: ServerMessage) => void): Promise<DispatchSession> {
		let session = this.sessions.get(clientId);
		if (!session) {
			const inflight = this.pending.get(clientId);
			if (inflight) {
				session = await inflight;
			} else {
				const creating = Promise.resolve().then(() => {
					let effectiveCwd = this.cwd;
					const saved = this.stateStore?.get(clientId);
					const engineSaved = this.stateStore?.getEngineSession?.(clientId, this.engine);
					const candidateCwd = engineSaved?.cwd || (this.engine !== "agy-quick" ? saved?.lastCwd : undefined);
					// agy-quick 固定以自身默认工作目录（如 ~/lbrain/mode/quick）作为初始目录，不被其他引擎留下的全局 lastCwd 覆盖
					if (candidateCwd && candidateCwd !== this.cwd) {
						try {
							if (existsSync(candidateCwd)) {
								effectiveCwd = candidateCwd;
							}
						} catch {}
					}
					// 只有真的从历史恢复到别的目录才算「打开过这个项目」；启动默认目录不登记，
					// 否则从没打开过的目录会以 lastUsed:0 出现在左栏项目列表里。
					if (effectiveCwd !== this.cwd && typeof this.stateStore?.remember === "function") {
						this.stateStore.remember(clientId, effectiveCwd, { promote: false });
					}

					const driver = this.driverFactory(effectiveCwd);
					const created = new UniversalSession({
						clientId,
						cwd: effectiveCwd,
						dataDir: this.dataDir,
						agentDir: this.agentDir,
						send,
						store: this.createScopedStore(clientId),
						stateStore: this.stateStore,
						driver,
						driverFactory: this.driverFactory,
						engine: this.engine,
						initialConvId: engineSaved?.sessionRef,
						pluginCommandsProvider: () => this.pluginCommandsProvider?.() ?? [],
						onQuit: () => this.onQuit?.() ?? false,
						findStreamingPeer: (cwd, convId) => this.findStreamingPeer(clientId, cwd, convId),
						listPeerStreamingTurns: () => this.listPeerStreamingTurns(clientId),
						notifyPeerViewers: (cwd, convId, opts) => this.notifyPeerViewers(clientId, cwd, convId, opts),
						broadcastPeerDelta: (cwd, convId, msg) => this.broadcastPeerDelta(clientId, cwd, convId, msg),
						listPeerBgTasks: () => this.listPeerBgTasks(clientId),
						listSiblingEngineBgTasks: () => this.siblingBgTasksProvider?.() ?? [],
						onBgTasksChanged: () => this.onBgTasksChanged?.(),
						onLocalConversations: (conversations) => this.onEngineConversations?.(clientId, conversations),
						onDisposed: () => this.onEngineClientDisposed?.(clientId),
					});
					this.sessions.set(clientId, created);
					return created;
				});
				this.pending.set(clientId, creating);
				try {
					session = await creating;
				} finally {
					this.pending.delete(clientId);
				}
			}
		}
		session.attachSink(send);
		void this.triggerInterruptedResume(clientId, session).catch(() => {});
		return session;
	}

	private async triggerInterruptedResume(clientId: string, session: UniversalSession): Promise<void> {
		if (!this.stateStore || session.isDisposed) return;
		await runEngineInterruptedResume({
			clientId,
			engineId: this.engine,
			stateStore: this.stateStore,
			isQuiesced: () => this.quiesced || session.isDisposed,
			emitNotice: (msg) => session.emitNotice(msg.level, msg.text, msg.textEn),
			restoreAndContinue: async (entry) => {
				if (
					entry.cwd &&
					normalizePathKey(entry.cwd) !== normalizePathKey(session.currentCwd) &&
					existsSync(entry.cwd)
				) {
					await session.setCwd(entry.cwd);
				}
				await session.switchSession("", entry.sessionId);
				if (session.isConversationLastTurnCompleted(entry.sessionId)) {
					console.log(
						`[resume:${this.engine}] 会话「${entry.title}」(${entry.sessionId ?? ""}) 最新轮次已在底层完成，跳过重启续跑`,
					);
					return;
				}
				void session.prompt(RESTART_RESUME_PROMPT).catch((err) => {
					const msg = err instanceof Error ? err.message : String(err);
					console.warn(`[resume:${this.engine}] 自动续跑发送失败「${entry.title}」:`, msg);
					session.emitNotice(
						"warning",
						`重启后自动续跑「${entry.title}」失败（${msg}），请手动发送消息继续。`,
						`Failed to automatically continue "${entry.title}" after restart (${msg}). Send a message to continue manually.`,
					);
				});
			},
		});
	}

	detach(clientId: string, send?: (msg: ServerMessage) => void): void {
		const session = this.sessions.get(clientId);
		if (session) {
			if (send) {
				session.detachSink(send);
			} else {
				session.dispose();
				this.sessions.delete(clientId);
			}
		}
	}

	get(clientId: string): DispatchSession | undefined {
		return this.sessions.get(clientId);
	}

	/**
	 * 为单个 clientId 包装存储代理：写入落盘后向同目录的其他客户端广播变更，
	 * 读操作（尤其是 listConversations 内部的 CLI 同步）直接委托原始 store，避免循环广播。
	 */
	private createScopedStore(clientId: string): UniversalSessionStore {
		const baseStore = this.store;
		const service = this;
		const scoped = Object.create(baseStore) as UniversalSessionStore;
		scoped.listConversations = (cwd: string) => baseStore.listConversations(cwd);
		scoped.loadConversation = (cwd: string, convId: string, opts?: { allowSiblingEngines?: boolean }) =>
			baseStore.loadConversation(cwd, convId, opts);
		scoped.saveConversation = async (cwd, conv) => {
			await baseStore.saveConversation(cwd, conv);
			if (conv?.id) {
				service.notifyConversationChange(clientId, cwd, conv.id, "updated");
			}
		};
		scoped.renameConversation = async (cwd: string, convId: string, title: string) => {
			await baseStore.renameConversation(cwd, convId, title);
			if (convId) {
				service.notifyConversationChange(clientId, cwd, convId, "updated");
			}
		};
		scoped.deleteConversation = async (cwd: string, convId: string) => {
			await baseStore.deleteConversation(cwd, convId);
			if (convId) {
				service.notifyConversationChange(clientId, cwd, convId, "deleted");
			}
		};
		return scoped;
	}

	/**
	 * 将某客户端的对话变更（新增/更新/重命名/删除）通知同工作目录下的其他客户端
	 */
	private notifyConversationChange(
		sourceClientId: string,
		cwd: string,
		convId: string,
		kind: "updated" | "deleted",
	): void {
		if (!cwd || !convId) return;
		const targetCwdKey = normalizePathKey(cwd);
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			if (normalizePathKey(session.currentCwd) !== targetCwdKey) continue;
			try {
				session.syncExternalConversation(cwd, convId, kind);
			} catch {}
		}
	}

	/** 查找正在对指定 convId 进行本地流式生成的其他客户端宿主会话（含宿主已切去其他目录但挂在 bgTurns 里的轮次） */
	private findStreamingPeer(sourceClientId: string, cwd: string, convId: string): UniversalSession | undefined {
		if (!cwd || !convId) return undefined;
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			if (session.isConvStreamingLocal(convId)) {
				return session;
			}
		}
		return undefined;
	}

	/** 汇总同引擎其他客户端正在运行中的会话（供左栏跨项目显示运行中状态） */
	private listPeerStreamingTurns(sourceClientId: string): Array<{ cwd: string; conv: UniversalConversation }> {
		const out: Array<{ cwd: string; conv: UniversalConversation }> = [];
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			out.push(...session.listLocalStreamingTurns());
		}
		return out;
	}

	/** 当宿主会话产生流式状态变更或轮次结束时，同步刷新同目录会话快照及跨目录客户端的运行中徽章 */
	private notifyPeerViewers(
		sourceClientId: string,
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	): void {
		if (!cwd || !convId) return;
		const targetCwdKey = normalizePathKey(cwd);
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			const sameCwd = normalizePathKey(session.currentCwd) === targetCwdKey;
			if (!sameCwd && !opts?.refreshSessions) continue;
			try {
				session.acceptPeerConversationUpdate(cwd, convId, sameCwd ? opts : { refreshSessions: true });
			} catch {}
		}
	}

	/** 将宿主会话产生的流式增量（message_delta / tool_delta）实时镜像转发给正在查看同一会话的其他客户端 */
	private broadcastPeerDelta(sourceClientId: string, cwd: string, convId: string, msg: ServerMessage): void {
		if (!cwd || !convId) return;
		const targetCwdKey = normalizePathKey(cwd);
		for (const [otherClientId, session] of this.sessions.entries()) {
			if (otherClientId === sourceClientId || !session || session.isDisposed) continue;
			if (normalizePathKey(session.currentCwd) !== targetCwdKey) continue;
			if (session.activeConversationId() !== convId) continue;
			try {
				session.forwardPeerDelta(msg);
			} catch {}
		}
	}

	async disposeAll(): Promise<void> {
		this.recordInterruptedRuns();
		for (const session of this.sessions.values()) {
			session.dispose();
		}
		this.sessions.clear();
		// 等待 dispose -> finalizeTurn 排队的异步会话写入全部原子落盘，防止优雅重启/停机掐断进行中轮次的工作记录
		try {
			await this.store.flush();
		} catch (err) {
			console.warn("[universal] disposeAll flush 失败:", err);
		}
	}

	recordInterruptedRuns(): void {
		if (!this.stateStore) return;
		const now = Date.now();
		for (const [clientId, session] of this.sessions.entries()) {
			if (!session || session.isDisposed) continue;
			try {
				const running = session.listLocalStreamingTurns();
				if (running.length === 0) continue;
				this.stateStore.saveInterrupted(
					clientId,
					running.map(({ cwd, conv }) => ({
						title: conv.title || "Untitled",
						cwd,
						at: now,
						engineId: this.engine,
						sessionId: conv.id,
					})),
					this.engine,
				);
			} catch {}
		}
	}

	async resumeInterruptedInBackground(clientId: string): Promise<void> {
		if (this.quiesced) return;
		const noop = () => {};
		const session = (await this.attach(clientId, noop)) as UniversalSession;
		session.detachSink(noop);
		await this.triggerInterruptedResume(clientId, session);
	}

	noteSocketOpen(): void {
		this.socketCount++;
	}

	noteSocketClose(): void {
		this.socketCount = Math.max(0, this.socketCount - 1);
	}

	isQuiesced(): boolean {
		return this.quiesced;
	}

	quiesce(): void {
		this.quiesced = true;
		this.quiescedSince = Date.now();
	}

	unquiesce(): void {
		this.quiesced = false;
		this.quiescedSince = undefined;
	}

	quiesceInfo(): { quiesced: boolean; quiescedSince?: number } {
		return { quiesced: this.quiesced, quiescedSince: this.quiescedSince };
	}

	serviceStatus(): {
		pid: number;
		version: string;
		cwd: string;
		quiesced: boolean;
		quiescedSince?: number;
		connectedClients: number;
		activeConversations: number;
		pendingMessages: number;
		service: UiServiceInfo | null;
	} {
		return {
			pid: process.pid,
			version: getAppVersion(),
			cwd: this.cwd,
			quiesced: this.quiesced,
			quiescedSince: this.quiescedSince,
			connectedClients: this.socketCount,
			activeConversations: this.activeConversations(),
			pendingMessages: this.pendingMessages(),
			service: null,
		};
	}

	activeConversations(): number {
		let count = 0;
		for (const s of this.sessions.values()) {
			count += s.activeConversations();
		}
		return count;
	}

	pendingMessages(): number {
		return 0;
	}

	applyPluginAgentTools(): void {}

	applyPluginCommandCatalog(): void {}

	applyPluginMarkers(): void {
		for (const session of this.sessions.values()) {
			session.pushSettings();
		}
	}

	refreshBackgroundServers(): void {}

	async setLocale(clientId: string, locale: string): Promise<void> {
		const session = this.sessions.get(clientId);
		if (session) {
			await session.setLocale(locale);
		}
	}

	getCapabilities(): AgentEngineCapabilities {
		const first = this.sessions.values().next().value;
		return first ? first.getCapabilities() : DEFAULT_UNIVERSAL_CAPABILITIES;
	}

	/** 聚合其他客户端/Tab 的活跃 agy 后台任务，支持跨会话统一展示与跳转 */
	private listPeerBgTasks(excludeClientId: string): BgServer[] {
		const out: BgServer[] = [];
		for (const [cid, session] of this.sessions.entries()) {
			if (cid === excludeClientId || session.isDisposed) continue;
			for (const item of session.collectLocalAgyBgTasks()) {
				out.push(item);
			}
		}
		return out;
	}

	/** 汇总本引擎服务实例内所有活跃会话的后台任务（供同族引擎实例聚合展示） */
	collectAllBgTasks(): BgServer[] {
		const combined = new Map<string, BgServer>();
		for (const session of this.sessions.values()) {
			if (session.isDisposed) continue;
			for (const item of session.collectLocalAgyBgTasks()) {
				const key = item.taskId || `${item.origin ?? ""}:${item.name ?? ""}:${item.since}`;
				if (!combined.has(key)) combined.set(key, item);
			}
		}
		return [...combined.values()];
	}

	/** 主动向本实例所有已连接客户端重推后台任务列表（由同族引擎任务变化触发） */
	refreshBgTasks(): void {
		for (const session of this.sessions.values()) {
			if (session.isDisposed) continue;
			session.refreshBgTasks();
		}
	}
}
