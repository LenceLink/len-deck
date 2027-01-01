/**
 * Pi Native CLI 会话运行态与生命周期管理（Layer 3）。
 *
 * 承载 Native CLI 绑定、事件流、状态更新、远程暂存清理、终端启停与 `newCliChat`。
 */

import { randomUUID } from "node:crypto";
import { rmSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
	createAgentSessionRuntime,
	SessionManager,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import { getMaxOpenConversations } from "../agent-formatters.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { resolveDataDir } from "../data-dir.js";
import { piSessionCatalog } from "../domains/session-catalog.js";
import { persistNativeCliConfig, validateNativeCliConfig } from "../native-cli.js";
import { cleanupRemoteNativeCliFiles } from "../native-cli-remote-files.js";
import { remoteNativeCliCleanupQueue } from "../native-cli-remote-cleanup.js";
import type { NativeCliSessionEvent } from "../native-cli-runtime.js";
import { prepareNativeCliSessionLaunch } from "../native-cli-session.js";
import {
	acceptNativeCliEvent,
	createNativeCliBinding,
	isNativeCliStagingPath,
	persistNativeCliBinding,
	readNativeCliBinding,
	type NativeCliBinding,
} from "../native-cli-state.js";
import type { NativeCliConfig, NativeCliStatus } from "../protocol.js";
import { terminatePersistentRemoteNativeCli } from "../remote-cli-persistence.js";
import {
	formatRemoteWorkspaceUri,
	getGlobalRemoteSshService,
	isRemoteWorkspaceUri,
	parseRemoteWorkspaceUri,
	resolveWorkspaceSessionDir,
} from "../remote-ssh-service.js";
import type { TerminalManager } from "../terminals.js";
import { cachedPiSessionCoreDeps, extendPiSessionCore, type PiSessionCore } from "./pi-session-core.js";

/** Native CLI 域依赖接口 */
export interface PiNativeCliDeps extends PiSessionCore {
	setCwdField: (cwd: string) => void;
	quiesceBlocked: () => boolean;
	scheduleSnapshot: () => void;
	notifyMobile: (
		conv: Conversation,
		kind: "done" | "approval" | "question" | "error",
		eventId: string,
		sessionId?: string,
		createdAt?: number,
	) => void;
	makeRoomForConversation: (cwd: string, needed: number) => boolean;
	maxOpenConversationsNotice: (limit: number) => { text: string; textEn: string };
	reserveConversationSlot: (cwd: string) => () => void;
	nextConversationId: () => string;
	makeTerminalManager: (id: string, cwd: string) => TerminalManager;
	makeRuntimeFactory: (terminals: TerminalManager, conversationId?: string) => CreateAgentSessionRuntimeFactory;
	makeConversation: (runtime: AgentSessionRuntime, id: string, terminals: TerminalManager) => Conversation;
	bindSession: (conv: Conversation) => Promise<void>;
	unwatchGit: () => void;
	invalidateSessionInfos: (filePath?: string) => void;
	pushSessionsForCwd: (cwd: string) => Promise<void>;
}

/** 归属校验：确认终端管理器当前属于对应 Native CLI 对话 */
export function nativeCliOwner(
	deps: PiNativeCliDeps,
	conversationId: string,
	manager: TerminalManager,
): Conversation | undefined {
	const conv = deps.convs.get(conversationId) ?? deps.pendingNativeCliConversations.get(conversationId);
	return conv?.nativeCli && conv.terminals === manager ? conv : void 0;
}

/** 持久化 Native CLI 绑定并刷新转录指纹，防止误判为外部陈旧修改 */
export function saveNativeCliBinding(deps: PiNativeCliDeps, conv: Conversation, binding: NativeCliBinding): void {
	persistNativeCliBinding(conv.session.sessionManager, binding);
	deps.refreshTranscriptSig(conv);
}

/** 读取或初始化 Native CLI 绑定 */
export function ensureNativeCliBinding(conv: Conversation): NativeCliBinding {
	if (!conv.nativeCli) throw new Error("Not a native CLI conversation");
	return (conv.nativeCliBinding ??=
		readNativeCliBinding(conv.session.sessionManager, conv.nativeCli.config, conv.cwd) ??
		createNativeCliBinding(conv.nativeCli.config, conv.cwd));
}

/** 为终端管理器安装 Native CLI 运行时钩子 */
export function configureNativeCliRuntime(
	deps: PiNativeCliDeps,
	conversationId: string,
	manager: TerminalManager,
	fallback?: Conversation,
): void {
	const owner = () =>
		nativeCliOwner(deps, conversationId, manager) ??
		(fallback?.nativeCli && !fallback.nativeCliClosed && fallback.terminals === manager ? fallback : void 0);
	manager.nativeCliRuntime = {
		reference: () => {
			const conv = owner();
			if (!conv) return void 0;
			const binding = ensureNativeCliBinding(conv);
			return { key: binding.key, nativeId: binding.nativeId };
		},
		prepare: async (_id, config, cwd, signal, onEvent, observeOnly) => {
			const conv = owner();
			if (!conv) throw new Error("CLI conversation is no longer owned by this client");
			const binding = ensureNativeCliBinding(conv);
			saveNativeCliBinding(deps, conv, binding);
			const prepared = await prepareNativeCliSessionLaunch(
				config,
				{ key: binding.key, nativeId: binding.nativeId },
				{
					cwd,
					dataDir: resolveDataDir(deps.stateStore?.dataDir),
					...(isRemoteWorkspaceUri(cwd) ? { service: getGlobalRemoteSshService() ?? void 0 } : {}),
					signal,
					lastEventId: binding.lastEventId,
					observeOnly,
					onEvent,
				},
			);
			if (prepared.ref.nativeId) binding.nativeId = prepared.ref.nativeId;
			saveNativeCliBinding(deps, conv, binding);
			return prepared;
		},
		onEvent: (terminalId, event) => {
			const conv = owner();
			if (conv?.nativeCli?.terminalId === terminalId) handleNativeCliEvent(deps, conv, event);
		},
		onStatus: (terminalId, status) => {
			const conv = owner();
			if (conv?.nativeCli?.terminalId === terminalId) updateNativeCliStatus(deps, conv, status);
		},
		onRetainFiles: (terminalId, paths) => {
			const conv = owner();
			if (!conv?.nativeCli?.config.keepAlive || conv.nativeCli.terminalId !== terminalId) return;
			if (paths.some((path) => !isNativeCliStagingPath(path))) throw new Error("Invalid remote CLI staging directory");
			const binding = ensureNativeCliBinding(conv);
			const all = [...new Set([...(binding.stagingPaths ?? []), ...paths])];
			if (all.length > 2048) throw new Error("Too many remote CLI staging directories");
			binding.stagingPaths = all;
			saveNativeCliBinding(deps, conv, binding);
		},
		onProcess: (terminalId, created) => {
			const conv = owner();
			if (conv?.nativeCli?.terminalId !== terminalId) return void 0;
			const binding = ensureNativeCliBinding(conv);
			if (created || !binding.processId) {
				binding.processId = randomUUID();
				if (created) void cleanupNativeCliResources(deps, conv);
				saveNativeCliBinding(deps, conv, binding);
			}
			return binding.processId;
		},
	};
}

/** 合并并广播 Native CLI 状态补丁 */
export function updateNativeCliStatus(
	deps: PiNativeCliDeps,
	conv: Conversation,
	patch: Partial<NativeCliStatus>,
): void {
	if (!conv.nativeCli) return;
	const status = { phase: "starting", updatedAt: Date.now(), ...conv.nativeCli.status, ...patch } as NativeCliStatus;
	if (status.error) status.error = status.error.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 512);
	conv.nativeCli = { ...conv.nativeCli, status };
	if (status.phase === "exited") void cleanupNativeCliResources(deps, conv);
	if (deps.convs.get(conv.id) === conv) {
		deps.scheduleSnapshot();
		deps.emitConversations();
	}
}

/** 处理 Native CLI 会话事件并向客户端与移动端扇出终态通知 */
export function handleNativeCliEvent(deps: PiNativeCliDeps, conv: Conversation, event: NativeCliSessionEvent): void {
	if (!conv.nativeCli || conv.nativeCliClosed || deps.isDisposed()) return;
	if (event.type === "error" && event.code === "event_observer") {
		updateNativeCliStatus(deps, conv, {
			nativeEvents: false,
			error: event.message,
			activity: void 0,
			phase: conv.terminals.getNativeCliTerminal(conv.nativeCli.terminalId)
				? "running"
				: (conv.nativeCli.status?.phase ?? "disconnected"),
		});
		return;
	}
	const binding = ensureNativeCliBinding(conv);
	const synthetic = event.type === "error" && event.code === "process_exit";
	if (
		event.type !== "working" &&
		!acceptNativeCliEvent(
			binding,
			event.eventId,
			!synthetic && (event.type !== "session" || Boolean(event.cursor)),
			event.type === "session" ? event.cursor : event.eventId,
		)
	)
		return;
	if (event.type === "session") binding.nativeId = event.nativeId;
	if (event.type !== "working") saveNativeCliBinding(deps, conv, binding);
	if (event.type === "session") {
		updateNativeCliStatus(deps, conv, { sessionId: event.nativeId, resumable: true });
		return;
	}
	const activity =
		event.type === "working" || event.type === "submitted"
			? "working"
			: event.type === "question"
				? "waiting_input"
				: event.type === "approval"
					? "waiting_approval"
					: "idle";
	const phase = conv.nativeCli.status?.phase;
	const disconnected = phase === "disconnected" || phase === "exited";
	updateNativeCliStatus(deps, conv, {
		phase: disconnected ? phase : activity === "idle" ? "running" : activity,
		activity,
		lastActivityAt: Date.now(),
		updatedAt: Date.now(),
		...(synthetic ? {} : { nativeEvents: true }),
		error: event.type === "error" ? event.message : void 0,
	});
	if (event.type === "submitted") {
		if (deps.convs.get(conv.id) === conv)
			deps.emit({
				type: "native_cli_prompt_submitted",
				eventId: event.eventId,
				conversationId: conv.id,
				sessionId: conv.session.sessionId,
				occurredAt: Date.now(),
			});
		return;
	}
	if (event.type === "working" || (event.type === "done" && event.aborted)) return;
	if (deps.convs.get(conv.id) !== conv || deps.isDisposed()) return;
	// Only the four terminal kinds fan out to clients and mobile.
	const kind =
		event.type === "approval" || event.type === "done" || event.type === "error" || event.type === "question"
			? event.type
			: undefined;
	if (!kind) return;
	const sessionId = conv.session.sessionId;
	deps.notifyMobile(conv, kind, `${binding.key}:${event.eventId}`);
	deps.emit({
		type: "native_cli_event",
		eventId: `${sessionId}:${binding.key}:${event.eventId}`,
		kind,
		conversationId: conv.id,
		sessionId,
		occurredAt: Date.now(),
	});
}

/** 清理远程 Native CLI 暂存目录 */
export async function cleanupNativeCliResources(deps: PiNativeCliDeps, conv: Conversation): Promise<void> {
	const binding = conv.nativeCliBinding;
	const paths = [...(binding?.stagingPaths ?? [])];
	const service = getGlobalRemoteSshService();
	if (!binding || !paths.length || !service || !isRemoteWorkspaceUri(conv.cwd)) return;
	const removed: string[] = [];
	for (let index = 0; index < paths.length; index += 32) {
		const batch = paths.slice(index, index + 32);
		try {
			await cleanupRemoteNativeCliFiles(service, conv.cwd, batch);
			removed.push(...batch);
		} catch {
			remoteNativeCliCleanupQueue.enqueue(service, conv.cwd, batch);
		}
	}
	binding.stagingPaths = binding.stagingPaths?.filter((path) => !removed.includes(path));
	if (deps.convs.get(conv.id) === conv) saveNativeCliBinding(deps, conv, binding);
}

/** 停止 Native CLI 对话及其远程 keep-alive 进程 */
export async function stopNativeCliConversation(conv: Conversation): Promise<void> {
	if (!conv.nativeCli) return;
	if (conv.nativeCli.config.keepAlive && !conv.terminals.hasPersistentNativeCli(conv.nativeCli.terminalId)) {
		const service = getGlobalRemoteSshService();
		if (!service) throw new Error("SSH service is unavailable; remote stop could not be confirmed");
		await terminatePersistentRemoteNativeCli(service, conv.cwd, ensureNativeCliBinding(conv).key);
	}
	await conv.terminals.stopNativeCli(conv.nativeCli.terminalId);
}

/** 启动 Native CLI 终端 */
export async function startNativeCliTerminal(
	deps: PiNativeCliDeps,
	conv: Conversation,
	cols = 100,
	rows = 30,
): Promise<void> {
	const cli = conv.nativeCli;
	const conversationId = conv.id;
	if (!cli) throw new Error("Not a native CLI conversation");
	deps.pendingCliManagers.add(conv.terminals);
	const alreadyPending = deps.pendingNativeCliConversations.has(conversationId);
	deps.pendingNativeCliConversations.set(conversationId, conv);
	try {
		ensureNativeCliBinding(conv);
		configureNativeCliRuntime(deps, conversationId, conv.terminals, conv);
		const terminal = await conv.terminals.createNativeCli(cli.terminalId, conv.cwd, cols, rows, conv.cwd, conv.title, {
			nativeCli: cli.config,
		});
		if (!terminal) throw new Error("Native CLI process could not be created");
	} finally {
		deps.pendingCliManagers.delete(conv.terminals);
		if (!alreadyPending) deps.pendingNativeCliConversations.delete(conversationId);
	}
}

/** 控制 Native CLI 终端（detach / reconnect / stop） */
export async function runPiControlNativeCli(
	deps: PiNativeCliDeps,
	conversationId: string,
	terminalId: string,
	action: "detach" | "reconnect" | "stop",
): Promise<void> {
	const conv = deps.convs.get(conversationId);
	if (!conv?.nativeCli || conv.nativeCli.terminalId !== terminalId)
		throw new Error("CLI terminal does not belong to this conversation");
	if (action === "detach") conv.terminals.detachNativeCli(terminalId);
	else if (action === "reconnect") await startNativeCliTerminal(deps, conv);
	else await stopNativeCliConversation(conv);
	deps.scheduleSnapshot();
}

/** 创建新的 Native CLI 对话 */
export async function runPiNewCliChat(
	deps: PiNativeCliDeps,
	config: NativeCliConfig,
	cwd?: string,
	onReady?: (id: string) => void,
): Promise<boolean> {
	if (deps.quiesceBlocked()) return false;
	let terminals: TerminalManager | undefined;
	let runtime: AgentSessionRuntime | undefined;
	let created: Conversation | undefined;
	let manager: SessionManager | undefined;
	let releaseSlot: (() => void) | undefined;
	let committed = false;
	let startupExpired = false;
	let startupDeadline: ReturnType<typeof setTimeout> | undefined;
	try {
		const checked = validateNativeCliConfig(config);
		delete checked.model;
		if (checked.preset !== "custom" && deps.getSettings().nativeCliInheritModel?.[checked.preset]) {
			const source = deps.convs.get(deps.getActiveId());
			const model = source?.nativeCli?.config.model ?? source?.session.model;
			if (model) checked.model = { provider: model.provider, id: model.id };
		}
		if (cwd !== undefined && (typeof cwd !== "string" || !cwd || cwd.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(cwd)))
			throw new Error("Invalid CLI working directory");
		const requestedCwd = cwd ?? deps.getCwd();
		const remote = isRemoteWorkspaceUri(requestedCwd);
		if (checked.keepAlive && !remote) throw new Error("CLI keep-alive requires an SSH workspace");
		const parsed = remote ? parseRemoteWorkspaceUri(requestedCwd) : null;
		if (remote && (!parsed || parsed.port < 1 || parsed.port > 65535)) throw new Error("Invalid SSH workspace URI");
		const targetCwd = parsed
			? formatRemoteWorkspaceUri(parsed.username, parsed.host, parsed.port, parsed.remotePath)
			: resolve(requestedCwd);
		if (parsed) {
			startupDeadline = setTimeout(() => {
				startupExpired = true;
				terminals?.killAll();
			}, 90_000);
			startupDeadline.unref?.();
			const service = getGlobalRemoteSshService();
			if (!service) throw new Error("SSH service is unavailable");
			if (!(await service.sftpStat(targetCwd, parsed.remotePath)).isDirectory)
				throw new Error("CLI working directory is not a remote directory");
		} else if (!statSync(targetCwd).isDirectory()) throw new Error("CLI working directory is not a directory");
		if (startupExpired) throw new Error("Remote CLI startup timed out");
		if (deps.isDisposed()) throw new Error("Client session closed while preparing CLI workspace");
		if (!deps.makeRoomForConversation(targetCwd, 1)) {
			const notice = deps.maxOpenConversationsNotice(getMaxOpenConversations());
			deps.emit({ type: "notice", level: "warning", ...notice });
			return false;
		}
		releaseSlot = deps.reserveConversationSlot(targetCwd);
		const id = deps.nextConversationId();
		terminals = deps.makeTerminalManager(id, targetCwd);
		const sessionBaseDir = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, targetCwd);
		manager = SessionManager.create(sessionBaseDir);
		runtime = await createAgentSessionRuntime(deps.makeRuntimeFactory(terminals, id), {
			cwd: sessionBaseDir,
			agentDir: deps.agentDir,
			sessionManager: manager,
		});
		if (startupExpired) throw new Error("Remote CLI startup timed out");
		if (deps.isDisposed()) throw new Error("Client session closed while creating CLI");
		const conv = deps.makeConversation(runtime, id, terminals);
		created = conv;
		conv.cwd = targetCwd;
		conv.nativeCli = { config: checked, terminalId: `cli-${id}` };
		conv.title = checked.preset === "custom" ? basename(checked.executable!) : `${checked.preset} CLI`;
		conv.listed = true;
		conv.independent = true;
		deps.pendingNativeCliConversations.set(id, conv);
		if (checked.keepAlive) {
			persistNativeCliConfig(manager, checked, conv.title);
			persistNativeCliBinding(manager, ensureNativeCliBinding(conv));
		}
		await startNativeCliTerminal(deps, conv);
		if (!checked.keepAlive) persistNativeCliConfig(manager, checked, conv.title);
		persistNativeCliBinding(manager, ensureNativeCliBinding(conv));
		await deps.bindSession(conv);
		if (startupExpired) throw new Error("Remote CLI startup timed out");
		if (deps.isDisposed()) throw new Error("Client session closed while creating CLI");
		const displaced = deps.displaceActive();
		deps.convs.set(id, conv);
		deps.setActiveId(id);
		committed = true;
		if (displaced) deps.removeConversation(displaced.id);
		if (deps.getCwd() !== targetCwd) {
			deps.setCwdField(targetCwd);
			deps.unwatchGit();
			deps.applyCwdSideEffects(targetCwd);
		}
		deps.invalidateSessionInfos();
		deps.emitConversations();
		deps.pushTerminals();
		deps.notifyConversationChanged();
		deps.pushSettings();
		deps.flushSnapshot(true);
		onReady?.(id);
		void publishNativeCliHistory(deps, targetCwd);
		return true;
	} catch (err) {
		if (!committed) {
			created?.unsubscribe?.();
			if (created?.nativeCli) created.nativeCliClosed = true;
			if (created) deps.planManager.unbindConversation(created.id);
			terminals?.killAll();
			try {
				await runtime?.dispose();
			} catch {}
			const file = manager?.getSessionFile();
			if (file && !created?.nativeCli?.config.keepAlive) {
				try {
					rmSync(file, { force: true });
				} catch {}
			}
		}
		deps.emit({
			type: "notice",
			level: "error",
			text: `新建 CLI 对话失败：${(err as Error).message}`,
			textEn: `Failed to create CLI conversation: ${(err as Error).message}`,
		});
		return false;
	} finally {
		if (created) deps.pendingNativeCliConversations.delete(created.id);
		if (startupDeadline) clearTimeout(startupDeadline);
		releaseSlot?.();
	}
}

/** 刷新 Native CLI 会话所属目录的历史会话列表 */
export async function publishNativeCliHistory(deps: PiNativeCliDeps, cwd: string): Promise<void> {
	await piSessionCatalog.awaitInFlight(cwd);
	deps.invalidateSessionInfos();
	await deps.pushSessionsForCwd(cwd);
}

const nativeCliCache = new WeakMap<object, PiNativeCliDeps>();

/** 构造 Native CLI 协作者依赖（宿主属性由 PiSessionCore getter 实时透传） */
export function createPiNativeCliDeps(core: PiSessionCore, host: any): PiNativeCliDeps {
	return cachedPiSessionCoreDeps(nativeCliCache, host, () => {
		const specific: Partial<PiNativeCliDeps> = {
			setCwdField: (cwd) => {
				host.cwd = cwd;
			},
			quiesceBlocked: () => host.quiesceBlocked(),
			scheduleSnapshot: () => host.scheduleSnapshot(),
			notifyMobile: (conv, kind, eventId, sessionId, createdAt) =>
				host.notifyMobile(conv, kind, eventId, sessionId, createdAt),
			makeRoomForConversation: (cwd, needed) => host.makeRoomForConversation(cwd, needed),
			maxOpenConversationsNotice: (limit) => host.maxOpenConversationsNotice(limit),
			reserveConversationSlot: (cwd) => host.reserveConversationSlot(cwd),
			nextConversationId: () => host.nextConversationId(),
			makeTerminalManager: (id, cwd) => host.makeTerminalManager(id, cwd),
			makeRuntimeFactory: (terminals, conversationId) => host.makeRuntimeFactory(terminals, undefined, conversationId),
			makeConversation: (runtime, id, terminals) => host.makeConversation(runtime, id, terminals),
			bindSession: (conv) => host.bindSession(conv),
			unwatchGit: () => host.filesHost.unwatchGit(),
			invalidateSessionInfos: (filePath) => host.invalidateSessionInfos(filePath),
			pushSessionsForCwd: (cwd) => host.pushSessionsForCwd(cwd),
		};
		return extendPiSessionCore<PiNativeCliDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}
