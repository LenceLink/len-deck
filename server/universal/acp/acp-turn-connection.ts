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
} from "./types.js";
import type { AcpSessionSlot, ActiveAcpRun, PersistentAcpState } from "./acp-session-slot.js";
import { spawnChildPiped } from "../../spawn-child.js";

const connLog = createLogger("acp-turn-connection");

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
}

/** 复用或拉起空闲常驻连接并挂载 slot / 注册保活定时器（供通用基类统一调用）。 */
export async function ensureAcpPersistentConnection(
	opts: EnsureAcpPersistentConnectionOptions,
): Promise<AcpConnection> {
	const existing = opts.slot.persistent;
	if (
		existing &&
		existing.connection.isAlive() &&
		existing.cwd === opts.cwd &&
		existing.launchKey === opts.launchKey &&
		existing.mcpKey === opts.mcpKey
	) {
		return existing.connection;
	}
	if (existing) await opts.slot.stopPersistent(opts.host);
	const opened = await openAcpPersistentConnection(opts);
	opts.slot.attachPersistent(opened.state);
	opts.slot.scheduleIdleTimer(opts.keepAliveIdleMs, opts.host, opts.hasActiveTurn);
	return opened.connection;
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

/** 统一收口一次 ACP 活跃回合：取消时先释放审批并通知引擎取消，再停止连接并等待 run.done。 */
export async function stopAcpRun(run: ActiveAcpRun, cancelMode: AcpCancelMode): Promise<void> {
	if (run.stopped) return run.stopped;
	run.stopped = (async () => {
		if (run.cancelled) {
			for (const entry of Array.from(run.pendingApprovals.values())) entry.resolve("cancel");
			run.pendingApprovals.clear();
			await run.connection?.settleRequests();
			if (run.sessionId) await run.connection?.cancel(run.sessionId, cancelMode);
		}
		if (run.connection) await run.connection.stop();
		await run.done;
	})();
	return run.stopped;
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
