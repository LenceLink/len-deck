/**
 * Pi 引擎 Layer 2：历史会话切换（switchSession）协调模块。
 *
 * 职责：承载按 sessionId/path 复用或新建会话的完整流程（并发去重、归属校验、
 * 历史预览、运行时创建、失败回滚与加载计时）。严禁反向导入 server/agent-service.ts。
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
	createAgentSessionRuntime,
	type AgentSession,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { getMaxOpenConversations } from "../agent-formatters.js";
import type { ClientStateStore } from "../client-state.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import { startLoadTiming } from "../load-timing.js";
import { createLogger } from "../logger.js";
import type { PreviewIdSeed } from "../pi-session-helpers.js";
import type { ServerMessage, UiMessage } from "../protocol.js";
import { resolveWorkspaceSessionDir, restoreWorkspaceUriFromSessionDir } from "../remote-ssh-service.js";
import { calibrateSessionLeaf } from "../session-branch.js";
import { openSessionManagerAsync, readSessionStoredCwd } from "../session-open.js";
import { isInsideSessionsDir } from "../session-search.js";
import type { TerminalManager } from "../terminals.js";
import { normalizeSessionAllowedTools } from "../tool-manager.js";

const agentLog = createLogger("agent-service");

/** 会话切换协调器依赖接口（由 ClientSession 组装注入，严禁反向依赖 ClientSession 类） */
export interface PiSessionSwitchDeps {
	agentDir: string;
	convs: Map<string, Conversation>;
	stateStore: ClientStateStore;
	openingSessions: Map<string, Promise<string | undefined>>;
	botExecution?: BotExecutionCapability;
	disposed: boolean;
	getActiveId: () => string;
	setActiveId: (id: string) => void;
	getCwd: () => string;
	setCwd: (cwd: string) => void;
	getConv: () => Conversation;
	quiesceBlocked: () => boolean;
	emit: (msg: ServerMessage) => void;
	flushSnapshot: (forceFull?: boolean) => void;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	emitConversations: () => void;
	pushTerminals: () => void;
	pushSlashCommands: () => void;
	pushSettings: () => void;
	notifyConversationChanged: () => void;
	refreshWebUi: () => void;
	emitGoalStatus: () => void;
	unwatchGit: () => void;
	switchConversation: (id: string) => Promise<void>;
	resolveSessionPathById: (sessionId: string) => Promise<string | null>;
	applyToolGating: (session: AgentSession, preset?: string) => void;
	setConversationIndependent: (convId: string, independent: boolean) => void;
	isTranscriptStaleForConv: (conv: Conversation, targetPath: string) => boolean;
	isConversationBusyForReload: (conv: Conversation) => boolean;
	removeConversation: (id: string, runtimeDisposed?: boolean) => void;
	repairTranscriptFileBeforeOpen: (targetPath: string) => Promise<unknown>;
	findSessionOwner?: (
		abs: string,
	) => { title: string; isStreaming: boolean; clientId: string; convId: string } | null | undefined;
	takeOverConversationElsewhere?: (ownerId: string, convId: string) => Promise<void>;
	releaseSchedulerConversation?: (ownerId: string, convId: string) => Promise<boolean>;
	prepareBotSessionResume?: (targetPath: string) => Promise<void>;
	nextConversationId: () => string;
	extractTranscriptPreview: (
		manager: SessionManager,
		maxPreview?: number,
	) => { totalMessages: number; previewMessages: UiMessage[]; idSeed?: PreviewIdSeed };
	seedConversationIds: (conv: Conversation, seed: PreviewIdSeed | undefined) => void;
	makeRoomForConversation: (cwd: string, needed: number, activeWillBeFreed?: boolean | (() => boolean)) => boolean;
	wouldDisplaceActive: () => boolean;
	emitMaxOpenConversationsReached: (targetPath: string) => void;
	makeTerminalManager: (conversationId: string, cwd: string) => TerminalManager;
	makeRuntimeFactory: (terminals: TerminalManager, apply: unknown, ownerId: string) => CreateAgentSessionRuntimeFactory;
	makeConversation: (runtime: AgentSessionRuntime, id: string, terminals: TerminalManager) => Conversation;
	displaceActive: () => Conversation | null;
	projectedOpenSlots: (cwd: string, displaced?: Conversation | null) => number;
	refreshTranscriptSig: (conv: Conversation) => void;
	noticeInterruptedCompaction: (conv: Conversation) => void;
	bindSession: (target?: Conversation) => Promise<void>;
	restoreProjectProviderKeysForCwd: (cwd: string) => Promise<void>;
	restoreProjectModelForCwd: (cwd: string) => Promise<void>;
	applyCwdSideEffects: (abs: string) => void;
}

/** 切换/打开历史会话（完整等价迁出 ClientSession.switchSession） */
export async function runPiSwitchSession(
	deps: PiSessionSwitchDeps,
	path: string,
	sessionId?: string,
	independent?: boolean,
	allowedTools?: string[],
): Promise<void> {
	if (deps.quiesceBlocked()) return;
	const normalizedAllowedTools = normalizeSessionAllowedTools(allowedTools);
	const timing = startLoadTiming();
	const sessionOpenT0 = performance.now();
	let outcome: "loaded" | "reused" | "stopped" | "error" = "stopped";
	let openedRuntime: AgentSessionRuntime | null = null;
	let openedTerminals: TerminalManager | null = null;
	// issue #943：同一份 transcript 的并发打开必须共用一次创建，否则两个请求各建一份 runtime、双写同一份记录。
	let openingKey: string | null = null;
	let openingPromise: Promise<string | undefined> | null = null;
	let settleOpening: (conversationId?: string) => void = () => {};
	let openedConversationId: string | undefined;
	let staleConvId: string | undefined;
	try {
		const emitSwitchAbort = (target: string, text: string, textEn: string) => {
			deps.emit({
				type: "transition_progress",
				kind: "session",
				target,
				phase: "error",
				progress: 100,
				text,
				textEn,
			});
			deps.flushSnapshot();
		};
		const wantSid = sessionId?.trim() ?? "";
		if (!path.trim() && wantSid) {
			for (const conv of deps.convs.values()) {
				let sid = "";
				try {
					sid = conv.session.sessionId;
				} catch {}
				if (sid === wantSid || conv.id === wantSid) {
					let sessionFile = "";
					try {
						sessionFile = conv.session.sessionFile ?? "";
					} catch {}
					if (
						sessionFile &&
						deps.isTranscriptStaleForConv(conv, resolve(sessionFile)) &&
						!deps.isConversationBusyForReload(conv)
					) {
						continue;
					}
					// 未传白名单时保留已有会话级白名单，避免查看器/其它客户端打开把受限会话放宽成全量工具
					if (normalizedAllowedTools) conv.sessionAllowedTools = normalizedAllowedTools;
					deps.applyToolGating(conv.session, conv.agentPreset);
					if (independent !== undefined) deps.setConversationIndependent(conv.id, independent);
					await deps.switchConversation(conv.id);
					outcome = "reused";
					deps.emit({
						type: "transition_progress",
						kind: "session",
						target: wantSid,
						phase: "done",
						progress: 100,
						text: "会话加载完成",
						textEn: "Session loaded",
					});
					return;
				}
			}
			const resolved = await deps.resolveSessionPathById(wantSid);
			if (!resolved) {
				deps.emit({
					type: "notice",
					level: "warning",
					text: `未找到会话：${wantSid}`,
					textEn: `Session not found: ${wantSid}`,
				});
				emitSwitchAbort(wantSid, `未找到会话：${wantSid}`, `Session not found: ${wantSid}`);
				return;
			}
			path = resolved;
		}
		const targetPath = resolve(path);
		if (!isInsideSessionsDir(deps.agentDir, targetPath)) {
			deps.emit({
				type: "notice",
				level: "error",
				text: "只能打开会话目录中的对话记录",
				textEn: "Only transcripts inside the session directory can be opened",
			});
			emitSwitchAbort(
				targetPath,
				"只能打开会话目录中的对话记录",
				"Only transcripts inside the session directory can be opened",
			);
			return;
		}

		for (const conv of deps.convs.values()) {
			const sessionFile = conv.session.sessionFile;
			if (sessionFile && resolve(sessionFile) === targetPath) {
				if (deps.isTranscriptStaleForConv(conv, targetPath) && !deps.isConversationBusyForReload(conv)) {
					staleConvId = conv.id;
					break;
				}
				// 未传白名单时保留已有会话级白名单，避免查看器/其它客户端打开把受限会话放宽成全量工具
				if (normalizedAllowedTools) conv.sessionAllowedTools = normalizedAllowedTools;
				deps.applyToolGating(conv.session, conv.agentPreset);
				if (independent !== undefined) deps.setConversationIndependent(conv.id, independent);
				await deps.switchConversation(conv.id);
				outcome = "reused";
				deps.emit({
					type: "transition_progress",
					kind: "session",
					target: targetPath,
					phase: "done",
					progress: 100,
					text: "会话加载完成",
					textEn: "Session loaded",
				});
				return;
			}
		}
		if (staleConvId && staleConvId !== deps.getActiveId()) {
			deps.removeConversation(staleConvId);
			staleConvId = undefined;
		}
		const staleActiveId = staleConvId && staleConvId === deps.getActiveId() ? staleConvId : undefined;

		// 正在打开同一份 transcript：等第一次创建的结果直接复用，绝不进第二遍创建（issue #943）。
		const inflight = deps.openingSessions.get(targetPath);
		if (inflight) {
			const ongoingId = await inflight.catch(() => undefined);
			const ongoing = ongoingId ? deps.convs.get(ongoingId) : undefined;
			if (ongoing) {
				// 未传白名单时保留已有会话级白名单
				if (normalizedAllowedTools) ongoing.sessionAllowedTools = normalizedAllowedTools;
				deps.applyToolGating(ongoing.session, ongoing.agentPreset);
				if (independent !== undefined) deps.setConversationIndependent(ongoing.id, independent);
				if (ongoing.id !== deps.getActiveId()) await deps.switchConversation(ongoing.id);
				outcome = "reused";
				deps.emit({
					type: "transition_progress",
					kind: "session",
					target: targetPath,
					phase: "done",
					progress: 100,
					text: "会话加载完成",
					textEn: "Session loaded",
				});
				deps.flushSnapshot();
				return;
			}
			// 第一份没打开成功：不再重复一轮长耗时创建，让用户重试即可。
			deps.emit({
				type: "notice",
				level: "warning",
				text: "该会话刚刚打开失败，请重试",
				textEn: "Opening this session just failed — please retry",
			});
			emitSwitchAbort(targetPath, "该会话刚刚打开失败，请重试", "Opening this session just failed — please retry");
			return;
		}
		openingKey = targetPath;
		openingPromise = new Promise<string | undefined>((resolveOpening) => {
			settleOpening = resolveOpening;
		});
		deps.openingSessions.set(targetPath, openingPromise);

		if (deps.botExecution) {
			deps.botExecution.assertActive();
			if (targetPath !== resolve(deps.botExecution.authorizedResumePath ?? ""))
				throw new Error("Bot transcript resume is not authorized");
			await deps.prepareBotSessionResume?.(targetPath);
			deps.botExecution.assertActive();
		}
		const owner = deps.findSessionOwner?.(targetPath);
		if (owner && deps.botExecution) throw new Error("Bot transcript still has an active owner");
		if (owner?.clientId.startsWith("scheduler:")) {
			// 定时任务的报告对话就是一条普通对话：不拦，也不做成「另一处」只读行。
			// 打开前让后台持有方放手（否则两个 writer 抢同一份转录）；正在跑就拒绝，
			// 让用户等这一轮结束再来（面板/历史随时可以再点）。
			const released = (await deps.releaseSchedulerConversation?.(owner.clientId, owner.convId)) ?? false;
			if (!released) {
				deps.emit({
					type: "notice",
					level: "warning",
					text: `这条对话正在被定时任务「${owner.title}」使用，等这一轮结束再打开（也可以到「定时任务」面板看进度）。`,
					textEn: `A scheduled task ("${owner.title}") is still running in this conversation. Open it after this run finishes, or watch progress in the Scheduled tasks panel.`,
				});
				emitSwitchAbort(targetPath, "定时任务运行中，暂不可打开", "Scheduled task is still running");
				return;
			}
		} else if (owner) {
			if (owner.isStreaming) {
				deps.emit({
					type: "notice",
					level: "warning",
					text: `该对话正在另一处运行中（「${owner.title}」），为避免两个 agent 同时写同一份记录，已停止打开。请等它结束后再试，或回到原窗口继续。`,
					textEn: `This conversation is running in another window ("${owner.title}"). Opening it here would create a second writer for the same transcript, so it was blocked. Wait for it to finish, or continue in the original window.`,
				});
				emitSwitchAbort(targetPath, "该对话正在另一处运行中", "Conversation is running in another window");
				return;
			}
			if (deps.takeOverConversationElsewhere) {
				agentLog.info("session_open_takeover", {
					path: targetPath,
					ownerClientId: owner.clientId,
					ownerConvId: owner.convId,
				});
				await deps.takeOverConversationElsewhere(owner.clientId, owner.convId);
				outcome = "reused";
				return;
			}
		}

		deps.emit({
			type: "transition_progress",
			kind: "session",
			target: targetPath,
			phase: "fs",
			progress: 28,
			text: "正在读取历史会话记录…",
			textEn: "Reading session transcript…",
		});
		await new Promise<void>((r) => setImmediate(r));
		timing.mark("resolve-and-ownership");
		await deps.repairTranscriptFileBeforeOpen(targetPath);
		timing.mark("repair");
		// 原工作目录已不存在（如 pi-delegate 临时 worktree 被清理）时，SDK 建 runtime 会因 stored cwd
		// 校验抛 MissingSessionCwdError，导致 #s= 深链、历史行点击与共享观战释放回切全部切不过去；
		// 回退到当前可用目录打开，保留完整转录可读。
		const storedCwd = readSessionStoredCwd(targetPath);
		let cwdFallback: string | undefined;
		if (storedCwd && !existsSync(storedCwd)) {
			const currentRuntimeCwd = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, deps.getCwd());
			cwdFallback = currentRuntimeCwd && existsSync(currentRuntimeCwd) ? currentRuntimeCwd : process.cwd();
		}
		const sessionManager = await openSessionManagerAsync(targetPath, cwdFallback);
		if (cwdFallback) {
			deps.emitNotice(
				"info",
				`原工作目录已不存在（${storedCwd}），已在 ${cwdFallback} 中打开该会话`,
				`Original working directory is missing (${storedCwd}); opened the session in ${cwdFallback}`,
			);
		}
		timing.mark("sdk-open");
		calibrateSessionLeaf(sessionManager);
		timing.mark("branch-calibration");
		const conversationId = deps.nextConversationId();
		let previewIdSeed: PreviewIdSeed | undefined;
		{
			const { totalMessages, previewMessages, idSeed } = deps.extractTranscriptPreview(sessionManager, 16);
			previewIdSeed = idSeed;
			deps.emit({
				type: "transition_progress",
				kind: "session",
				target: targetPath,
				phase: "transcript",
				progress: 62,
				text:
					totalMessages > 0
						? `已流式载入会话记录（${totalMessages} 条消息），正在挂载智能体环境…`
						: "会话记录已就绪，正在挂载智能体环境…",
				textEn:
					totalMessages > 0
						? `Streamed session transcript (${totalMessages} messages), mounting agent runtime…`
						: "Transcript ready, mounting agent runtime…",
				totalMessages,
				...(previewMessages.length > 0 ? { previewMessages } : {}),
				...(idSeed ? { conversationId, sessionFile: targetPath } : {}),
			});
			await new Promise<void>((r) => setImmediate(r));
		}
		timing.mark("preview");
		const rawSessionCwd = sessionManager.getCwd();
		const targetCwd = restoreWorkspaceUriFromSessionDir(rawSessionCwd);
		const runtimeCwd = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, targetCwd);
		if (!deps.makeRoomForConversation(targetCwd, 1, () => Boolean(staleActiveId) || deps.wouldDisplaceActive())) {
			deps.emitMaxOpenConversationsReached(targetPath);
			return;
		}
		openedTerminals = deps.makeTerminalManager(conversationId, targetCwd);
		openedRuntime = await createAgentSessionRuntime(
			deps.makeRuntimeFactory(openedTerminals, undefined, conversationId),
			{
				cwd: runtimeCwd,
				agentDir: deps.agentDir,
				sessionManager,
			},
		);

		timing.mark("runtime-init");

		const oldListed = deps.getConv().listed;
		const displaced = deps.displaceActive();
		const displacedForSlots = displaced ?? (staleActiveId ? (deps.convs.get(staleActiveId) ?? null) : null);
		const openInProject = deps.projectedOpenSlots(targetCwd, displacedForSlots);
		const maxOpenConversations = getMaxOpenConversations();
		if (
			openInProject > maxOpenConversations &&
			!deps.makeRoomForConversation(
				targetCwd,
				1,
				Boolean(staleActiveId) || (displaced?.cwd === targetCwd && !displaced?.isSubagent && !displaced?.pinned),
			)
		) {
			deps.getConv().listed = oldListed;
			openedTerminals.killAll();
			await openedRuntime.dispose();
			openedRuntime = null;
			openedTerminals = null;
			deps.emitMaxOpenConversationsReached(targetPath);
			return;
		}

		const conv = deps.makeConversation(openedRuntime, conversationId, openedTerminals);
		deps.seedConversationIds(conv, previewIdSeed);
		if (independent !== undefined) {
			conv.session.sessionManager.appendCustomEntry("webui/independent", { independent });
			conv.independent = independent;
		}
		// 本端追加后立即刷新转录指纹，避免同一转录的并发打开把它误判为外部修改而驱逐重建
		deps.refreshTranscriptSig(conv);
		conv.sessionAllowedTools = normalizedAllowedTools;
		conv.listed = true;
		conv.promptedSinceActive = true;
		conv.viewOnly = true;
		if (deps.stateStore?.isSessionPinned(targetCwd, targetPath)) {
			conv.pinned = true;
			conv.listed = true;
			conv.viewOnly = false;
		}
		deps.noticeInterruptedCompaction(conv);
		const prevActiveId = deps.getActiveId();
		deps.convs.set(conv.id, conv);
		deps.setActiveId(conv.id);
		// 必须在 conv 注册进 convs 后再门控：applyToolGating 通过 convOfSession 查 conv 读取白名单
		deps.applyToolGating(conv.session, conv.agentPreset);
		try {
			await deps.bindSession(conv);
		} catch (bindErr) {
			// bindSession 失败时回滚新会话与 activeId，并保留 openedRuntime/openedTerminals 供外层 catch 释放
			if (deps.convs.get(conv.id) === conv) deps.convs.delete(conv.id);
			if (deps.getActiveId() === conv.id && prevActiveId && deps.convs.has(prevActiveId)) {
				deps.setActiveId(prevActiveId);
			}
			throw bindErr;
		}
		openedConversationId = conv.id;
		openedRuntime = null;
		openedTerminals = null;
		if (displaced) deps.removeConversation(displaced.id);
		if (staleActiveId && staleActiveId !== conv.id && deps.convs.has(staleActiveId)) {
			deps.removeConversation(staleActiveId);
		}
		timing.mark("bind-session");
		deps.setCwd(targetCwd);
		deps.unwatchGit();
		deps.applyCwdSideEffects(targetCwd);
		{
			const convId = deps.getActiveId();
			void (async () => {
				try {
					await deps.restoreProjectProviderKeysForCwd(targetCwd);
					if (deps.disposed || deps.getActiveId() !== convId || deps.getCwd() !== targetCwd) return;
					if (!deps.botExecution) await deps.restoreProjectModelForCwd(targetCwd);
					if (deps.disposed || deps.getActiveId() !== convId || deps.getCwd() !== targetCwd) return;
					deps.flushSnapshot();
				} catch (err) {
					agentLog.warn("project_restore_failed", { convId, cwd: targetCwd, err });
				}
			})();
		}
		deps.getConv().lastActiveAt = Date.now();
		deps.refreshWebUi();
		deps.emitConversations();
		deps.emitGoalStatus();
		deps.pushTerminals();
		void deps.pushSlashCommands();
		deps.notifyConversationChanged();
		deps.pushSettings();
		deps.emit({
			type: "transition_progress",
			kind: "session",
			target: targetPath,
			phase: "done",
			progress: 100,
			text: "会话加载完成",
			textEn: "Session loaded",
		});
		outcome = "loaded";
		const openDurMs = Math.round(performance.now() - sessionOpenT0);
		agentLog.info("session_open", { path: targetPath, convId: conv.id, cwd: targetCwd, durMs: openDurMs });
		if (openDurMs >= 2000) {
			agentLog.warn("session_open_slow", { convId: conv.id, durMs: openDurMs });
		}
		timing.mark("workspace-and-settings");
		deps.flushSnapshot();
		timing.mark("snapshot-send");
	} catch (err) {
		outcome = "error";
		const failDurMs = Math.round(performance.now() - sessionOpenT0);
		agentLog.warn("session_open_failed", { path: path || sessionId || "", err, durMs: failDurMs });
		if (failDurMs >= 2000) {
			agentLog.warn("session_open_slow", {
				convId: openedConversationId ?? (path || sessionId || ""),
				durMs: failDurMs,
			});
		}
		openedTerminals?.killAll();
		if (openedRuntime) await openedRuntime.dispose().catch(() => {});
		deps.emit({
			type: "transition_progress",
			kind: "session",
			target: path || sessionId || "",
			phase: "error",
			progress: 100,
			text: `切换会话失败：${(err as Error).message}`,
			textEn: `Failed to switch session: ${(err as Error).message}`,
		});
		deps.emit({
			type: "notice",
			level: "error",
			text: `切换会话失败：${(err as Error).message}`,
			textEn: `Failed to switch session: ${(err as Error).message}`,
		});
	} finally {
		settleOpening(openedConversationId);
		if (openingKey && openingPromise && deps.openingSessions.get(openingKey) === openingPromise) {
			deps.openingSessions.delete(openingKey);
		}
		timing.finish(outcome);
	}
	if (outcome !== "loaded") deps.flushSnapshot();
}
