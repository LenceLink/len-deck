import type { AcpLaunchSpec } from "./acp-driver.js";
import type { SlashCommandInfo } from "../../protocol.js";
import { createLogger } from "../../logger.js";
import { AcpConnection, AcpRpcError } from "./connection.js";
import { isAcpAuthRetryError, type AcpNegotiatedCapabilities } from "./acp-flavor.js";
import type {
	AcpAvailableCommand,
	AcpCancelMode,
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpMcpServer,
	AcpServerRequest,
} from "./types.js";
import type { AcpSessionSlot, ActiveAcpRun, PersistentAcpState } from "./acp-session-slot.js";
import { spawnChildPiped } from "../../spawn-child.js";

const connLog = createLogger("acp-turn-connection");

export const DEFAULT_CONFIG_OPTION_TIMEOUT_MS = 20_000;
type AcpRpcResult = Record<string, any> | undefined;

export function withConfigErrorContext(error: unknown, context: string): unknown {
	if (!(error instanceof Error) || error.message.includes(`(${context})`)) return error;
	return new Error(`${error.message} (${context})`, { cause: error });
}

export class AcpConfigOptionQueue {
	private tail: Promise<void> = Promise.resolve();
	enqueue<T>(op: () => Promise<T>): Promise<T> {
		const run = this.tail.then(() => op());
		this.tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}
}

async function configRpc(
	conn: AcpConnection,
	method: string,
	params: Record<string, unknown>,
	timeoutMs: number,
	context: string,
): Promise<AcpRpcResult> {
	try {
		return await conn.request<Record<string, any>>(method, params, timeoutMs);
	} catch (error) {
		if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return undefined;
		throw withConfigErrorContext(error, context);
	}
}

export function trySetAcpSessionModel(
	conn: AcpConnection,
	sessionId: string,
	modelId: string,
	timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
): Promise<AcpRpcResult> {
	if (!sessionId || !modelId || modelId === "default") return Promise.resolve(undefined);
	return configRpc(
		conn,
		"session/set_model",
		{ sessionId, modelId },
		timeoutMs,
		`modelId=${modelId}, timeoutMs=${timeoutMs}`,
	);
}

export async function trySetAcpSessionMode(
	conn: AcpConnection,
	sessionId: string,
	modeId: string,
	timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
): Promise<void> {
	if (!sessionId || !modeId) return;
	await configRpc(
		conn,
		"session/set_mode",
		{ sessionId, modeId },
		timeoutMs,
		`modeId=${modeId}, timeoutMs=${timeoutMs}`,
	);
}

export function trySetAcpConfigOption(
	conn: AcpConnection,
	sessionId: string,
	configId: string,
	value: unknown,
	timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
): Promise<AcpRpcResult> {
	if (!sessionId || !configId || value === undefined) return Promise.resolve(undefined);
	return configRpc(
		conn,
		"session/set_config_option",
		{ sessionId, configId, value },
		timeoutMs,
		`configId=${configId}, timeoutMs=${timeoutMs}`,
	);
}

export interface CreateTurnConnectionOptions {
	readonly existingState?: PersistentAcpState;
	readonly keepAlive: boolean;
	readonly cwd: string;
	readonly acpLabel: string;
	readonly launch: AcpLaunchSpec;
	readonly launchKey: string;
	readonly mcpKey: string;
	readonly slot: AcpSessionSlot;
	readonly onUpdate: (notification: { method: string; params: Record<string, any> }) => void;
	readonly onRequest: (request: AcpServerRequest) => Promise<unknown>;
}

/** 复用常驻连接或按需拉起新 ACP 子进程连接（单源封装 spawn 与 persistentState 挂载）。 */
export function createTurnAcpConnection(opts: CreateTurnConnectionOptions): {
	connection: AcpConnection;
	persistentState?: PersistentAcpState;
} {
	if (opts.existingState) {
		opts.existingState.onUpdate = opts.onUpdate;
		opts.existingState.onRequest = opts.onRequest;
		return { connection: opts.existingState.connection, persistentState: opts.existingState };
	}
	const { launch } = opts;
	const spawned = spawnChildPiped({
		cmd: launch.file,
		args: launch.args,
		cwd: opts.cwd,
		...(launch.env ? (launch.inheritEnv ? { inheritEnv: launch.env as NodeJS.ProcessEnv } : { env: launch.env }) : {}),
	});
	if (opts.keepAlive) {
		const state: PersistentAcpState = {
			connection: undefined as unknown as AcpConnection,
			initResult: undefined as unknown as AcpInitializeResult,
			cwd: opts.cwd,
			launchKey: opts.launchKey,
			mcpKey: opts.mcpKey,
			loadedSessionId: "",
			hasBoundSession: false,
			idleTimer: null,
			onUpdate: opts.onUpdate,
			onRequest: opts.onRequest,
		};
		const conn = new AcpConnection(
			spawned.child,
			spawned,
			opts.acpLabel,
			(msg) => state.onUpdate(msg),
			(req) => state.onRequest(req),
		);
		state.connection = conn;
		opts.slot.attachPersistent(state);
		return { connection: conn, persistentState: state };
	}
	return {
		connection: new AcpConnection(spawned.child, spawned, opts.acpLabel, opts.onUpdate, opts.onRequest),
		persistentState: undefined,
	};
}

export interface OpenAcpPersistentConnectionOptions {
	readonly cwd: string;
	readonly acpLabel: string;
	readonly launch: AcpLaunchSpec;
	readonly launchKey: string;
	readonly mcpKey: string;
	readonly initOptions: AcpInitializeOptions;
	readonly beforeSessionOpen: (connection: AcpConnection, initResult: AcpInitializeResult) => Promise<void>;
	readonly onIdleUpdate: (notification: { method: string; params: Record<string, any> }) => void;
}

/**
 * 打开一条新的常驻 ACP 连接并完成 initialize 握手（不含 slot 挂载与保活注册）。
 * 供方言在空闲态按需拉起常驻进程（如回滚、分叉、临时问答）时复用。
 */
export async function openAcpPersistentConnection(
	opts: OpenAcpPersistentConnectionOptions,
): Promise<{ connection: AcpConnection; state: PersistentAcpState }> {
	const { launch } = opts;
	const spawned = spawnChildPiped({
		cmd: launch.file,
		args: launch.args,
		cwd: opts.cwd,
		...(launch.env ? (launch.inheritEnv ? { inheritEnv: launch.env as NodeJS.ProcessEnv } : { env: launch.env }) : {}),
	});
	const state: PersistentAcpState = {
		connection: undefined as unknown as AcpConnection,
		initResult: undefined as unknown as AcpInitializeResult,
		cwd: opts.cwd,
		launchKey: opts.launchKey,
		mcpKey: opts.mcpKey,
		loadedSessionId: "",
		hasBoundSession: false,
		idleTimer: null,
		onUpdate: (msg) => opts.onIdleUpdate(msg),
		onRequest: async (req) => {
			throw new AcpRpcError(`Unsupported ${opts.acpLabel} idle request: ${req.method}`, -32601);
		},
	};
	const connection = new AcpConnection(
		spawned.child,
		spawned,
		opts.acpLabel,
		(msg) => state.onUpdate(msg),
		(req) => state.onRequest(req),
	);
	state.connection = connection;
	try {
		state.initResult = await connection.initialize(opts.initOptions);
		await opts.beforeSessionOpen(connection, state.initResult);
	} catch (error) {
		await connection.stop().catch(() => undefined);
		throw error;
	}
	return { connection, state };
}

export interface EnsureAcpPersistentConnectionOptions extends OpenAcpPersistentConnectionOptions {
	readonly slot: AcpSessionSlot;
	readonly host: object;
	readonly keepAliveIdleMs: number;
	readonly hasActiveTurn: () => boolean;
	/** 允许在存在并发活跃回合或挂起 RPC 时复用已有存活连接（配置一致时绝不杀连接）。 */
	readonly allowBusyReuse?: boolean;
	/** 配置变化需要重建进程时，判断是否允许停旧重建（默认 `!hasActiveTurn()`）。 */
	readonly canRestart?: () => boolean;
	/** 当连接配置变化需要新建进程时，延迟解析最新启动参数，确保在旧连接 stop 之后再计算。 */
	readonly resolveLaunch?: () => Promise<{ launch: AcpLaunchSpec; launchKey: string; mcpKey: string }>;
}

/** 复用或拉起空闲常驻连接并挂载 slot / 注册保活定时器（并发建连严格串行去重，严禁误杀活跃连接）。 */
export async function ensureAcpPersistentConnection(
	opts: EnsureAcpPersistentConnectionOptions,
): Promise<AcpConnection> {
	return opts.slot.runEnsureSerialized(async () => {
		const spec = opts.resolveLaunch
			? await opts.resolveLaunch()
			: { launch: opts.launch, launchKey: opts.launchKey, mcpKey: opts.mcpKey };
		const existing = opts.slot.persistent;
		const existingAlive = Boolean(existing?.connection.isAlive());
		const sameConfig =
			existingAlive &&
			existing!.cwd === opts.cwd &&
			existing!.launchKey === spec.launchKey &&
			existing!.mcpKey === spec.mcpKey;
		const hasPendingRpc = existingAlive && existing!.connection.pendingRequestCount > 0;
		const allowRestart = opts.canRestart ? opts.canRestart() : !opts.hasActiveTurn();
		if (sameConfig && (!hasPendingRpc || opts.allowBusyReuse === true || opts.hasActiveTurn())) {
			return existing!.connection;
		}
		if (existingAlive && (hasPendingRpc || !allowRestart)) {
			// 连接正在服务活跃回合或挂起 RPC：配置一致则安全复用，配置冲突则拒绝重建而非误杀活跃进程
			if (sameConfig) return existing!.connection;
			throw new Error(`${opts.acpLabel} 常驻进程正忙，无法在活跃请求期间切换配置重建连接`);
		}
		if (existing) await opts.slot.stopPersistent(opts.host);
		const freshSpec = opts.resolveLaunch ? await opts.resolveLaunch() : spec;
		const opened = await openAcpPersistentConnection({
			...opts,
			launch: freshSpec.launch,
			launchKey: freshSpec.launchKey,
			mcpKey: freshSpec.mcpKey,
		});
		opts.slot.attachPersistent(opened.state);
		opts.slot.scheduleIdleTimer(opts.keepAliveIdleMs, opts.host, opts.hasActiveTurn);
		return opened.connection;
	});
}

/** 按协商能力与偏好打开/恢复一次 ACP 回合会话（支持认证重试与历史会话恢复失败单次重试）。 */
export async function openAcpTurnSession(
	connection: AcpConnection,
	caps: AcpNegotiatedCapabilities,
	currentSessionId: string,
	sessionParams: Record<string, unknown>,
	preferResume: boolean,
	acpLabel: string,
	autoAuthenticate: boolean,
	setReplaying: (replaying: boolean) => void,
	retryResumeOnce = false,
): Promise<{ sessionId: string; sessionResult: Record<string, any> }> {
	const methodId = caps.authMethodId ?? "";
	const request = async (
		method: "session/new" | "session/load" | "session/resume",
		params: Record<string, unknown>,
	) => {
		try {
			return await connection.request<Record<string, any>>(method, params);
		} catch (error) {
			if (!autoAuthenticate || !isAcpAuthRetryError(error, methodId)) throw error;
			await connection.request("authenticate", { methodId }, 15_000);
			return await connection.request<Record<string, any>>(method, params);
		}
	};
	const withId = { ...sessionParams, sessionId: currentSessionId };
	if (currentSessionId && preferResume && caps.resumeSession) {
		try {
			const sessionResult = (await request("session/resume", withId)) ?? { sessionId: currentSessionId };
			return { sessionId: String(sessionResult.sessionId ?? currentSessionId), sessionResult };
		} catch (error) {
			if (retryResumeOnce) {
				// 历史会话恢复失败只重试一次，仍失败直接抛错，严禁静默降级 session/new 覆盖原会话
				try {
					const sessionResult = (await request("session/resume", withId)) ?? { sessionId: currentSessionId };
					return { sessionId: String(sessionResult.sessionId ?? currentSessionId), sessionResult };
				} catch (retryError) {
					throw retryError instanceof Error ? retryError : error;
				}
			}
			if (!(error instanceof AcpRpcError && error.code === -32601 && caps.loadSession)) throw error;
		}
	} else if (!(currentSessionId && caps.loadSession)) {
		const sessionResult = (await request("session/new", sessionParams)) ?? {};
		if (typeof sessionResult.sessionId !== "string" || sessionResult.sessionId.trim().length === 0) {
			throw new Error(`${acpLabel} session/new returned no sessionId`);
		}
		return { sessionId: String(sessionResult.sessionId), sessionResult };
	}
	setReplaying(true);
	try {
		const sessionResult = (await request("session/load", withId)) ?? { sessionId: currentSessionId };
		return { sessionId: String(sessionResult.sessionId ?? currentSessionId), sessionResult };
	} finally {
		setReplaying(false);
	}
}

export interface StopAcpRunOptions {
	gracefulAbortTimeoutMs?: number;
	keepConnectionOnGraceful?: boolean;
	onBeforeAbort?: () => void;
}

/** 统一收口一次 ACP 活跃回合：支持优雅 cancel 宽限保留常驻连接，强制停止或超时路径确保彻底停止进程。 */
export async function stopAcpRun(
	run: ActiveAcpRun,
	cancelMode: AcpCancelMode,
	opts?: StopAcpRunOptions,
): Promise<{ keptAlive: boolean }> {
	const wantForceKill = !opts?.keepConnectionOnGraceful || (opts?.gracefulAbortTimeoutMs ?? 0) <= 0;
	if (run.stopped) {
		if (wantForceKill) run.cancelGrace?.();
		await run.stopped;
		if (wantForceKill && run.connection?.isAlive()) {
			await run.connection.stop().catch(() => undefined);
			await run.done;
			return { keptAlive: false };
		}
		return { keptAlive: Boolean(run.connection?.isAlive()) };
	}
	let keptAlive = false;
	let forceKilledDuringGrace = false;
	run.stopped = (async () => {
		if (run.cancelled) {
			opts?.onBeforeAbort?.();
			for (const entry of Array.from(run.pendingApprovals.values())) entry.resolve("cancel");
			run.pendingApprovals.clear();
			const graceMs = opts?.gracefulAbortTimeoutMs ?? 0;
			if (!wantForceKill && graceMs > 0 && run.connection?.isAlive() && run.sessionId) {
				await run.connection.cancel(run.sessionId, cancelMode);
				let graceTimer: ReturnType<typeof setTimeout> | undefined;
				let finishGrace: ((completed: boolean) => void) | undefined;
				const gracePromise = new Promise<boolean>((resolve) => {
					finishGrace = resolve;
					graceTimer = setTimeout(() => resolve(false), graceMs);
					graceTimer.unref?.();
				});
				run.cancelGrace = () => {
					forceKilledDuringGrace = true;
					if (graceTimer) clearTimeout(graceTimer);
					finishGrace?.(false);
				};
				const completedInGrace = await Promise.race([run.done.then(() => true), gracePromise]);
				run.cancelGrace = undefined;
				if (graceTimer) clearTimeout(graceTimer);
				if (completedInGrace && !forceKilledDuringGrace && run.connection.isAlive()) {
					keptAlive = true;
					return;
				}
			} else {
				await run.connection?.settleRequests();
				if (run.sessionId) await run.connection?.cancel(run.sessionId, cancelMode);
			}
		}
		if (run.connection) await run.connection.stop();
		await run.done;
	})();
	await run.stopped;
	if (wantForceKill && run.connection?.isAlive()) {
		await run.connection.stop().catch(() => undefined);
		await run.done;
		return { keptAlive: false };
	}
	return { keptAlive };
}

export interface AcpForkSessionOptions {
	readonly cwd: string;
	readonly sessionId: string;
	readonly acpLabel: string;
	readonly driverName: string;
	readonly initOptions: AcpInitializeOptions;
	readonly autoAuthenticate: boolean;
	readonly resolveLaunch: () => Promise<{
		file: string;
		args: string[];
		env?: Record<string, string | undefined>;
		inheritEnv?: boolean;
	}>;
	readonly beforeSessionOpen: (connection: AcpConnection, initResult: AcpInitializeResult) => Promise<void>;
	readonly getSessionParams: (mcpServers: AcpMcpServer[]) => Record<string, unknown>;
	readonly getMcpServers: () => AcpMcpServer[];
	readonly negotiateCaps: (initResult: AcpInitializeResult) => AcpNegotiatedCapabilities;
}

/** 通用 ACP `session/fork` 一次性连接流程（无状态方言默认实现）。 */
export async function forkAcpSession(opts: AcpForkSessionOptions): Promise<string> {
	let spawned: ReturnType<typeof spawnChildPiped> | undefined;
	let connection: AcpConnection | undefined;
	try {
		const launch = await opts.resolveLaunch();
		spawned = spawnChildPiped({
			cmd: launch.file,
			args: launch.args,
			cwd: opts.cwd,
			...(launch.env
				? launch.inheritEnv
					? { inheritEnv: launch.env as NodeJS.ProcessEnv }
					: { env: launch.env }
				: {}),
		});
		const conn = new AcpConnection(
			spawned.child,
			spawned,
			opts.acpLabel,
			() => {},
			async (request) => {
				throw new AcpRpcError(`Unsupported ${opts.acpLabel} request during fork: ${request.method}`, -32601);
			},
		);
		connection = conn;
		const initResult = await conn.initialize(opts.initOptions);
		await opts.beforeSessionOpen(conn, initResult);
		const caps = opts.negotiateCaps(initResult);
		if (!caps.forkSession) return "";
		const params = { ...opts.getSessionParams(opts.getMcpServers()), sessionId: opts.sessionId };
		const methodId = caps.authMethodId ?? "";
		const forkRequest = async () => {
			try {
				return await conn.request<Record<string, any>>("session/fork", params, 15_000);
			} catch (error) {
				if (!opts.autoAuthenticate || !isAcpAuthRetryError(error, methodId)) throw error;
				await conn.request("authenticate", { methodId }, 15_000);
				return await conn.request<Record<string, any>>("session/fork", params, 15_000);
			}
		};
		const forked = await forkRequest();
		return typeof forked?.sessionId === "string" ? forked.sessionId : "";
	} catch (err) {
		connLog.warn("acp_fork_failed", { driver: opts.driverName, err });
		return "";
	} finally {
		if (connection) await connection.stop().catch(() => undefined);
		else if (spawned) await spawned.stop().catch(() => undefined);
	}
}

/** 通用内置斜杠命令状态：记录引擎下发命令与变更标记，供各驱动复用。 */
export class AcpSlashCommandState {
	private commands: AcpAvailableCommand[] = [];
	private changed = false;
	set(commands: AcpAvailableCommand[]): void {
		this.commands = commands;
		this.changed = true;
	}
	list(): SlashCommandInfo[] {
		return this.commands.map((cmd) => ({
			name: cmd.name,
			description: cmd.description || cmd.name,
			source: "builtin",
		}));
	}
	handles(name: string): boolean {
		const bare = name.replace(/^\//, "");
		return this.commands.some((cmd) => cmd.name.replace(/^\//, "") === bare);
	}
	consumeChanged(): boolean {
		const changed = this.changed;
		this.changed = false;
		return changed;
	}
}

export function parseAcpAvailableCommands(raw: unknown[]): AcpAvailableCommand[] {
	return raw
		.filter((command: any) => typeof command?.name === "string" && command.name.trim())
		.map((command: any) => ({
			name: String(command.name),
			...(typeof command.description === "string" ? { description: command.description } : {}),
			...(command.input && typeof command.input === "object" ? { input: command.input } : {}),
		}));
}

export function parseAcpPlanEntries(entries: unknown[]): Array<{ content: string; status: string; priority?: string }> {
	return entries
		.filter((item: any) => item && typeof item === "object" && typeof item.content === "string")
		.map((item: any) => ({
			content: String(item.content),
			status: String(item.status ?? "pending"),
			...(typeof item.priority === "string" ? { priority: item.priority } : {}),
		}));
}
