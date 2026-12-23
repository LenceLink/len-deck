import type { AgentEventSink, AgentTurnUsage } from "../driver-base.js";
import { touchPersistentEngine, unregisterPersistentEngine } from "../../domains/engine-idle-timeout.js";
import { AcpConnection, AcpRpcError } from "./connection.js";
import {
	dispatchAcpToolUpdate,
	handleAcpPermissionRequest,
	isMismatchedAcpSession,
	parseAcpAvailableCommands,
	parseAcpPlanEntries,
	type AcpAdapterFlavor,
	type AcpRequestContext,
	type AcpUpdateContext,
} from "./acp-flavor.js";
import { handleAcpFsRequest } from "./acp-fs-rpc.js";
import { AcpConfigOptionQueue } from "./acp-turn-connection.js";
import {
	acpElicitationContent,
	askAcpElicitationQuestions,
	formatAcpQuestionAnswersText,
	handleAcpElicitationRequest,
	parseAcpUsage,
} from "./protocol-helpers.js";
import type {
	AcpAvailableCommand,
	AcpContentBlock,
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpMcpServer,
	AcpPermissionRequestParams,
	AcpPromptResult,
	AcpServerRequest,
} from "./types.js";

/** 方言在 configureSession 阶段请求基类重建一次常驻进程（如模型目录刷新）时抛出的通用哨兵。 */
export class AcpSessionRestartRequested extends Error {
	constructor(message = "acp session restart requested") {
		super(message);
		this.name = "AcpSessionRestartRequested";
	}
}
export { isMismatchedAcpSession };
export interface PendingApprovalEntry {
	params: AcpPermissionRequestParams;
	resolve: (decision: "approve" | "edit" | "deny" | "cancel") => void;
}
export interface ActiveAcpRun {
	connection: AcpConnection;
	sessionId: string;
	sink: AgentEventSink;
	done: Promise<void>;
	cancelled: boolean;
	stopped?: Promise<void>;
	/** 优雅取消宽限期的中断句柄：强制停止（forceKill/dispose）时立刻结束等待而非苦等超时。 */
	cancelGrace?: () => void;
	pendingApprovals: Map<string, PendingApprovalEntry>;
	/** 当前回合运行时（供支持并发 steer 的方言复用 prompt 接管原语）。 */
	runtime?: AcpTurnRuntime;
}
export interface PersistentAcpState {
	connection: AcpConnection;
	initResult: AcpInitializeResult;
	cwd: string;
	launchKey: string;
	mcpKey: string;
	loadedSessionId: string;
	hasBoundSession: boolean;
	idleTimer: ReturnType<typeof setTimeout> | null;
	onUpdate: (notification: { method: string; params: Record<string, any> }) => void;
	onRequest: (request: AcpServerRequest) => Promise<unknown>;
}
type AcpUsage = AgentTurnUsage;
type AcpPersistentConn = { connection: AcpConnection; sessionId: string };
export function mergeAcpUsage(prev: AcpUsage | undefined, next: AcpUsage | undefined): AcpUsage | undefined {
	if (!next) return prev;
	if (!prev) return next;
	const sum = (a?: number, b?: number) => (a ?? 0) + (b ?? 0);
	const contextTokens = next.contextTokens ?? prev.contextTokens;
	const contextWindow = next.contextWindow ?? prev.contextWindow;
	return {
		inputTokens: sum(prev.inputTokens, next.inputTokens),
		cacheReadTokens: sum(prev.cacheReadTokens, next.cacheReadTokens),
		...(prev.cacheWriteTokens || next.cacheWriteTokens
			? { cacheWriteTokens: sum(prev.cacheWriteTokens, next.cacheWriteTokens) }
			: {}),
		outputTokens: sum(prev.outputTokens, next.outputTokens),
		...(contextTokens !== undefined ? { contextTokens } : {}),
		...(contextWindow !== undefined ? { contextWindow } : {}),
	};
}
export interface AcpSlotReuseOptions {
	keepAlive: boolean;
	cwd: string;
	launchKey: string;
	mcpKey: string;
	targetSessionId: string;
	requireCleanProcessOnSessionSwitch?: boolean;
}
export class AcpSessionSlot {
	private state?: PersistentAcpState;
	private generation = 0;
	private workLeases = 0;
	private idleRequestStack: Array<(request: AcpServerRequest) => Promise<unknown>> = [];
	private readonly configQueue = new AcpConfigOptionQueue();
	private ensureChain: Promise<unknown> = Promise.resolve();
	get persistent(): PersistentAcpState | undefined {
		return this.state;
	}
	get currentGeneration(): number {
		return this.generation;
	}
	get activeWorkLeases(): number {
		return this.workLeases;
	}
	acquireWork(): void {
		this.workLeases++;
		this.clearIdleTimer();
	}
	releaseWork(): void {
		this.workLeases = Math.max(0, this.workLeases - 1);
	}
	runEnsureSerialized<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.ensureChain.then(fn, fn);
		this.ensureChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}
	isAlive(): boolean {
		return Boolean(this.state?.connection.isAlive());
	}
	canReuse(opts: AcpSlotReuseOptions): boolean {
		const s = this.state;
		if (!opts.keepAlive || !s || !s.connection.isAlive()) return false;
		if (s.cwd !== opts.cwd || s.launchKey !== opts.launchKey || s.mcpKey !== opts.mcpKey) return false;
		if (s.connection.pendingRequestCount > 0) return false;
		if (opts.requireCleanProcessOnSessionSwitch) {
			const bound = s.hasBoundSession || Boolean(s.loadedSessionId);
			if (bound && (!opts.targetSessionId || s.loadedSessionId !== opts.targetSessionId)) return false;
		}
		return true;
	}
	attachPersistent(state: PersistentAcpState): void {
		this.generation++;
		this.state = state;
		this.idleRequestStack = [];
	}
	detachIfConnection(connection: AcpConnection | undefined, host?: object): void {
		if (this.state && this.state.connection === connection) {
			this.generation++;
			this.clearIdleTimer();
			this.state = undefined;
			this.idleRequestStack = [];
			if (host) unregisterPersistentEngine(host);
		}
	}
	invalidateLoadedSession(sessionId?: string): void {
		if (!this.state) return;
		// 仅清空 loadedSessionId、保留 hasBoundSession，确保 requireCleanProcessOnSessionSwitch 换干净进程重载
		if (!sessionId || this.state.loadedSessionId === sessionId) {
			this.state.loadedSessionId = "";
		}
	}
	getPersistentConnection(expectedSessionId: string, expectedCwd: string): AcpPersistentConn | undefined {
		const s = this.state;
		if (!s || !s.connection.isAlive() || !s.loadedSessionId || s.connection.pendingRequestCount > 0) return undefined;
		if (s.loadedSessionId !== expectedSessionId || s.cwd !== expectedCwd) return undefined;
		return { connection: s.connection, sessionId: s.loadedSessionId };
	}
	getPersistentInitResult(): AcpInitializeResult | undefined {
		return this.state?.initResult;
	}
	clearIdleTimer(): void {
		if (this.state?.idleTimer) {
			clearTimeout(this.state.idleTimer);
			this.state.idleTimer = null;
		}
	}
	enqueueConfigOp<T>(op: () => Promise<T>): Promise<T> {
		return this.configQueue.enqueue(op);
	}
	async withIdleRequestHandler<T>(
		handler: (request: AcpServerRequest) => Promise<unknown>,
		fn: () => Promise<T>,
	): Promise<T> {
		const state = this.state;
		if (!state) return fn();
		const stack = this.idleRequestStack;
		if (stack.length === 0) stack.push(state.onRequest);
		stack.push(handler);
		state.onRequest = handler;
		try {
			return await fn();
		} finally {
			const idx = stack.lastIndexOf(handler);
			if (idx >= 0) stack.splice(idx, 1);
			if (this.state === state && stack.length > 0) {
				state.onRequest = stack[stack.length - 1];
			}
			if (stack.length <= 1) stack.length = 0;
		}
	}
	/** 登记常驻引擎池并安排空闲回收；touchPersistentEngine 可能同步 LRU 淘汰清空 state，需重新读取。 */
	scheduleIdleTimer(idleMs: number, host: object, isBusy: () => boolean): void {
		if (!this.state) return;
		this.clearIdleTimer();
		touchPersistentEngine(host, { isBusy, stop: () => this.stopPersistent(host) });
		const target = this.state;
		const gen = this.generation;
		if (!target || idleMs <= 0) return;
		target.idleTimer = setTimeout(() => {
			target.idleTimer = null;
			if (this.state !== target || this.generation !== gen) return;
			if (isBusy()) this.scheduleIdleTimer(idleMs, host, isBusy);
			else void this.stopPersistent(host);
		}, idleMs);
		target.idleTimer.unref?.();
	}
	restoreIdleTimerIfAlive(idleMs: number, host: object, isBusy: () => boolean): void {
		const target = this.state;
		if (!target || !target.connection.isAlive()) return;
		this.scheduleIdleTimer(idleMs, host, isBusy);
	}
	async stopPersistent(host: object, opts?: { skipConnectionStop?: boolean }): Promise<void> {
		const state = this.state;
		this.generation++;
		this.clearIdleTimer();
		this.state = undefined;
		this.idleRequestStack = [];
		unregisterPersistentEngine(host);
		// 在 await connection.stop() 之前同步通知宿主清理旧连接关联状态，避免异步醒来后误清新连接/新回合
		if (state) {
			const hook = (host as { onPersistentStopped?: () => void }).onPersistentStopped;
			if (typeof hook === "function") hook.call(host);
			if (!opts?.skipConnectionStop) await state.connection.stop().catch(() => undefined);
		}
	}
}
type AcpTurnCompleteBase = { usage?: AgentTurnUsage; model?: string; sessionId?: string; stopReason?: string };
type AcpCustomRequestResult = { handled: true; result: unknown } | { handled: false };
type AcpTurnFinishedCtx = { sessionId: string; cancelled: boolean; errored: boolean };
export interface AcpTurnHost {
	readonly flavor: AcpAdapterFlavor;
	readonly cwd: string;
	readonly acpLabel: string;
	readonly driverName: string;
	readonly inputTokensExcludeCached: boolean;
	setSessionId(sessionId: string): void;
	getCurrentModel(): string | undefined;
	currentPermissionMode?(): string;
	nextApprovalId(): number;
	buildTurnCompletePayload(base: AcpTurnCompleteBase): Parameters<AgentEventSink["onTurnComplete"]>[0];
	onCustomUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void;
	onCustomRequest(request: AcpServerRequest, ctx: AcpRequestContext): Promise<AcpCustomRequestResult>;
	onTurnActivity(sessionId: string): void;
	onTurnFinished(ctx: AcpTurnFinishedCtx): void;
	onCrossSessionUpdate?(notification: { method: string; params: Record<string, any> }): void;
	setAvailableCommands(commands: AcpAvailableCommand[]): void;
}
export class AcpTurnRuntime {
	replaying = false;
	lastStopReason: string | undefined;
	private readonly sink: AgentEventSink;
	private readonly flavor: AcpAdapterFlavor;
	private readonly toolState = { started: new Set<string>(), ended: new Set<string>() };
	private readonly pendingAsyncElicitations = new Set<Promise<{ replyText: string | null }>>();
	private settled = false;
	errored = false;
	private promptInFlight = false;
	private activePromptPromise?: Promise<AcpPromptResult>;
	/** 被并发 prompt 接管后旧 RPC 结束时的回调（用于释放确认窗/气泡落位）。 */
	private replacedPromptCallbacks = new WeakMap<Promise<AcpPromptResult>, () => void>();
	/** 已结算过用量与交棒回调的旧 RPC 集合（支持任意次连续 steer 独立结算且绝不重复计费）。 */
	private settledReplacedPrompts = new WeakSet<Promise<AcpPromptResult>>();
	private usage: AgentTurnUsage | undefined;
	private contextWindow: number | undefined;
	constructor(
		readonly run: ActiveAcpRun,
		private readonly host: AcpTurnHost,
		private readonly end: () => void,
	) {
		this.sink = run.sink;
		this.flavor = host.flavor;
	}
	noteSession(sessionId: unknown): void {
		if (typeof sessionId !== "string" || !sessionId) return;
		this.run.sessionId = sessionId;
		this.host.setSessionId(sessionId);
		this.sink.onSessionStarted?.(sessionId);
	}
	private settleReplacedPrompt(
		prev: Promise<AcpPromptResult>,
		res: AcpPromptResult | undefined,
		onReplaced?: () => void,
	): void {
		if (this.settledReplacedPrompts.has(prev)) return;
		this.settledReplacedPrompts.add(prev);
		if (res?.usage) {
			const parsed = parseAcpUsage(res.usage, this.contextWindow, {
				inputExcludesCached: this.host.inputTokensExcludeCached,
			});
			this.usage = mergeAcpUsage(this.usage, parsed);
		}
		onReplaced?.();
	}
	/** 通用并发 prompt 接管原语：用新 session/prompt 替换当前活跃等待链，并为每个被替换的旧 RPC 独立绑定结算。 */
	replaceActivePrompt(promise: Promise<AcpPromptResult>, onReplaced?: () => void): { restore: () => void } {
		promise.catch(() => undefined);
		const prev = this.activePromptPromise;
		let restored = false;
		if (prev) {
			if (onReplaced) this.replacedPromptCallbacks.set(prev, onReplaced);
			void prev.then(
				(res) => {
					if (restored || this.activePromptPromise === prev) return;
					this.settleReplacedPrompt(prev, res, this.replacedPromptCallbacks.get(prev));
					this.replacedPromptCallbacks.delete(prev);
				},
				() => {
					if (restored || this.activePromptPromise === prev) return;
					this.settleReplacedPrompt(prev, undefined, this.replacedPromptCallbacks.get(prev));
					this.replacedPromptCallbacks.delete(prev);
				},
			);
		}
		this.activePromptPromise = promise;
		return {
			restore: () => {
				restored = true;
				if (this.activePromptPromise === promise) {
					this.activePromptPromise = prev;
					if (prev) this.replacedPromptCallbacks.delete(prev);
				}
			},
		};
	}
	finishTurn = (error?: Error, stopReason?: string): boolean => {
		if (this.settled) return false;
		this.settled = true;
		if (error) this.errored = true;
		const { run, sink } = this;
		try {
			for (const entry of Array.from(run.pendingApprovals.values())) entry.resolve("cancel");
			run.pendingApprovals.clear();
			if (!run.cancelled) {
				if (error) sink.onError(error);
				else {
					let hookError: Error | undefined;
					try {
						this.flavor.beforeFinishTurn?.({ sessionId: run.sessionId, sink, cancelled: run.cancelled });
					} catch (err) {
						hookError = err instanceof Error ? err : new Error(String(err));
					}
					if (hookError) {
						this.errored = true;
						sink.onError(hookError);
					} else {
						sink.onTurnComplete(
							this.host.buildTurnCompletePayload({
								usage: this.usage,
								model: this.host.getCurrentModel(),
								sessionId: run.sessionId,
								stopReason: stopReason ?? this.lastStopReason,
							}),
						);
					}
				}
			}
		} finally {
			try {
				this.host.onTurnFinished({ sessionId: run.sessionId, cancelled: run.cancelled, errored: this.errored });
			} finally {
				this.end();
			}
		}
		return true;
	};
	async handleRequest(request: AcpServerRequest): Promise<unknown> {
		const { run, sink, flavor } = this;
		if (run.cancelled || this.settled) {
			if (request.method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
			if (request.method === "elicitation/create") return { action: "cancel" };
			throw new AcpRpcError(`Turn already settled for ${request.method}`, -32601);
		}
		if (!isMismatchedAcpSession(request.params?.sessionId, run.sessionId)) this.host.onTurnActivity(run.sessionId);
		const reqCtx: AcpRequestContext = { connection: run.connection, sessionId: run.sessionId, sink };
		const custom = await this.host.onCustomRequest(request, reqCtx);
		if (custom.handled) return custom.result;
		if (request.method === "elicitation/create") {
			if (isMismatchedAcpSession(request.params?.sessionId, run.sessionId)) return { action: "cancel" };
			const controller = run.connection.createQuestionController();
			if (flavor.isAsyncElicitation?.(request.params) !== true) {
				try {
					return await handleAcpElicitationRequest(request.params, sink, controller);
				} finally {
					run.connection.finishQuestionController(controller);
				}
			}
			let resolveOutcome!: (outcome: { replyText: string | null }) => void;
			let outcomeResolved = false;
			const settleOutcome = (outcome: { replyText: string | null }) => {
				if (outcomeResolved) return;
				outcomeResolved = true;
				resolveOutcome(outcome);
			};
			const pending = new Promise<{ replyText: string | null }>((resolve) => (resolveOutcome = resolve));
			this.pendingAsyncElicitations.add(pending);
			try {
				const { questions, schema, result } = await askAcpElicitationQuestions(request.params, sink, controller);
				if (result === null || (typeof result === "object" && !Array.isArray(result))) {
					settleOutcome({ replyText: null });
					return { action: "cancel" };
				}
				if (this.promptInFlight) {
					settleOutcome({ replyText: null });
					return { action: "accept", content: acpElicitationContent(questions, schema, result) };
				}
				const replyText = formatAcpQuestionAnswersText(questions, result).trim();
				settleOutcome({ replyText: replyText || null });
				// 原 session/prompt 已返回：取消异步问卷避免适配器起后台回合，由 prompt 循环补发后续 prompt
				return { action: "cancel" };
			} finally {
				// 异常路径兜底 resolve，防止 runPromptLoop 正在 await 的 Promise.all 永久挂起
				settleOutcome({ replyText: null });
				this.pendingAsyncElicitations.delete(pending);
				run.connection.finishQuestionController(controller);
			}
		}
		if (request.method === "session/request_permission") {
			const params = request.params as AcpPermissionRequestParams;
			const mode = this.host.currentPermissionMode;
			return handleAcpPermissionRequest(params, reqCtx, flavor, sink, run, mode, () => this.host.nextApprovalId());
		}
		if (flavor.enableWorkspaceFsRpc) {
			const fsResult = await handleAcpFsRequest(request, reqCtx, this.host.cwd);
			if (fsResult.handled) return fsResult.result;
		}
		throw new AcpRpcError(`Unsupported ${this.host.acpLabel} request: ${request.method}`, -32601);
	}
	onUpdate({ method, params }: { method: string; params: Record<string, any> }): void {
		const { run, sink } = this;
		if (run.cancelled || this.settled || method !== "session/update") return;
		const update = params?.update ?? {};
		const kind = update.sessionUpdate;
		if (isMismatchedAcpSession(params?.sessionId, run.sessionId)) {
			// 非主回合 sessionId 统一交由宿主跨会话出口分拣（单回合驱动默认空实现即丢弃，多会话驱动按 sid 精确认领）
			this.host.onCrossSessionUpdate?.({ method, params });
			return;
		}
		this.host.onTurnActivity(run.sessionId);
		const ctx = (): AcpUpdateContext => ({ sessionId: run.sessionId, replaying: this.replaying, sink });
		if (this.flavor.handleSessionUpdate?.(update, ctx())) return;
		if (this.replaying && kind !== "available_commands_update") {
			this.host.onCustomUpdate(update, ctx());
			return;
		}
		const text = typeof update.content?.text === "string" ? update.content.text : undefined;
		if (kind === "agent_message_chunk" && text) return (this.flavor.onTextDelta?.(text, ctx()), sink.onTextDelta(text));
		if (kind === "agent_thought_chunk" && text) sink.onThinkingDelta(text);
		else if (kind === "tool_call" || kind === "tool_call_update") {
			dispatchAcpToolUpdate(update, kind, ctx(), this.flavor, this.host.driverName, this.toolState);
		} else if (kind === "usage_update") {
			if (typeof update.size === "number") this.contextWindow = update.size;
			this.flavor.onUsageUpdate?.(update, ctx());
		} else if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
			this.host.setAvailableCommands(parseAcpAvailableCommands(update.availableCommands));
		} else if (kind === "plan" && Array.isArray(update.entries)) {
			sink.onPlanUpdate?.(parseAcpPlanEntries(update.entries));
		} else {
			this.host.onCustomUpdate(update, ctx());
		}
	}
	async runPromptLoop(connection: AcpConnection, content: AcpContentBlock[]): Promise<void> {
		let nextPromptContent: AcpContentBlock[] | null = content;
		while (nextPromptContent && !this.run.cancelled && !this.settled) {
			this.promptInFlight = true;
			let promptResult: AcpPromptResult;
			let finalPromise!: Promise<AcpPromptResult>;
			try {
				const params = { sessionId: this.run.sessionId, prompt: nextPromptContent };
				const initial = connection.request<AcpPromptResult>("session/prompt", params, 0);
				this.activePromptPromise = initial;
				for (;;) {
					const current: Promise<AcpPromptResult> = this.activePromptPromise ?? initial;
					try {
						promptResult = (await current) ?? {};
					} catch (error) {
						// 被并发 steer 接管后旧 RPC 的迟到异常直接忽略，继续等待最新活跃 prompt
						if (this.activePromptPromise !== current) {
							this.settleReplacedPrompt(current, undefined, this.replacedPromptCallbacks.get(current));
							this.replacedPromptCallbacks.delete(current);
							continue;
						}
						throw error;
					}
					if (this.activePromptPromise !== current) {
						this.settleReplacedPrompt(current, promptResult, this.replacedPromptCallbacks.get(current));
						this.replacedPromptCallbacks.delete(current);
						continue;
					}
					finalPromise = current;
					break;
				}
			} finally {
				this.promptInFlight = false;
				this.activePromptPromise = undefined;
			}
			this.lastStopReason = promptResult.stopReason;
			if (!this.settledReplacedPrompts.has(finalPromise)) {
				const parsed = parseAcpUsage(promptResult.usage, this.contextWindow, {
					inputExcludesCached: this.host.inputTokensExcludeCached,
				});
				this.usage = mergeAcpUsage(this.usage, parsed);
			}
			nextPromptContent = null;
			if (this.run.cancelled || promptResult.stopReason === "cancelled") break;
			if (this.pendingAsyncElicitations.size > 0) {
				const outcomes = await Promise.all(Array.from(this.pendingAsyncElicitations));
				const replies = outcomes.map((entry) => entry.replyText).filter((text): text is string => Boolean(text));
				if (replies.length > 0 && !this.run.cancelled) {
					nextPromptContent = [{ type: "text", text: replies.join("\n\n") }];
				}
			}
		}
	}
}
export {
	AcpConfigOptionQueue,
	DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	openAcpTurnSession,
	stopAcpRun,
	trySetAcpConfigOption,
	trySetAcpSessionMode,
	trySetAcpSessionModel,
	withConfigErrorContext,
} from "./acp-turn-connection.js";
