/**
 * Pi 会话创建与强制重置协调器（Layer 2）。
 *
 * 承载 `newChat` 与 `performForceResetConversation` 完整流程（含会话复用、
 * 新会话模型/思考级别恢复、工作区上限校验与失败回滚）。
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	createAgentSessionRuntime,
	SessionManager,
	type AgentSession,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import { getMaxOpenConversations } from "../agent-formatters.js";
import type { ClientStateStore } from "../client-state.js";
import type { SessionFileRepair } from "../compaction-markers.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { findDanglingToolCalls, healDanglingToolCallFile, type DanglingCause } from "../dangling-tools.js";
import { botChatSessionDir, createBotChatCapability } from "../device-center/bot-chat.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import { disposeEvalSession } from "../eval-tool.js";
import type { GoalService } from "../goal-service.js";
import { createLogger } from "../logger.js";
import type { PlanManager } from "../plan-manager.js";
import type { ServerMessage } from "../protocol.js";
import { resolveWorkspaceSessionDir } from "../remote-ssh-service.js";
import { assertSupportedTranscriptVersion } from "../session-open.js";
import type { SettingsService } from "../settings-service.js";
import type { SubagentTemplate } from "../subagent-templates.js";
import type { TerminalManager } from "../terminals.js";
import { normalizeSessionAllowedTools, PI_AGENT_PRESETS } from "../tool-manager.js";
import { finishTurnTiming } from "../turn-timing.js";

const agentLog = createLogger("agent-service");

/** 会话创建与强制重置依赖接口 */
export interface PiSessionCreateDeps {
	agentDir: string;
	convs: Map<string, Conversation>;
	stateStore: ClientStateStore;
	planManager: PlanManager;
	pendingBotChat: Map<string, BotExecutionCapability>;
	settingsSvc: SettingsService;
	goalSvc: GoalService;
	cwd: string;
	activeId: string;
	getActiveConv: () => Conversation;
	getSession: () => AgentSession;
	getRuntime: () => AgentSessionRuntime;
	isDisposed: () => boolean;
	hasSharedModelRuntime: () => boolean;
	setActiveId: (id: string) => void;
	quiesceBlocked: () => boolean;
	emit: (msg: ServerMessage) => void;
	emitConversations: () => void;
	flushSnapshot: (forceFull?: boolean) => void;
	pushSettings: () => void;
	pushTerminals: () => void;
	pushSlashCommands: () => Promise<void>;
	notifyConversationChanged: () => void;
	invalidateSessionInfos: (filePath?: string) => void;
	openManagerAndRuntime: (
		makeManager: () => SessionManager,
		makeRuntime: (m: SessionManager) => Promise<AgentSessionRuntime>,
		locateFile: () => Promise<string | undefined>,
		onTranscriptLoaded?: (m: SessionManager) => Promise<void> | void,
	) => Promise<{ manager: SessionManager; runtime: AgentSessionRuntime; repair: SessionFileRepair | null }>;
	makeRuntimeFactory: (
		terminals: TerminalManager,
		apply?: SubagentTemplate,
		ownerId?: string,
		initialModel?: Parameters<AgentSession["setModel"]>[0],
		targetPreset?: string,
		noSpawnTools?: boolean,
	) => CreateAgentSessionRuntimeFactory;
	makeConversation: (runtime: AgentSessionRuntime, id: string, terminals: TerminalManager) => Conversation;
	nextConversationId: () => string;
	makeTerminalManager: (conversationId: string, cwd: string) => TerminalManager;
	bindSession: (target?: Conversation) => Promise<void>;
	removeConversation: (id: string, runtimeDisposed?: boolean) => void;
	switchConversation: (id: string) => Promise<void>;
	newChat: (preset?: string, ephemeral?: boolean) => Promise<boolean>;
	displaceActive: () => Conversation | null;
	makeRoomForConversation: (cwd: string, needed: number) => boolean;
	countOpenConversations: (cwd: string) => number;
	maxOpenConversationsNotice: (limit: number) => { text: string; textEn: string };
	reserveConversationSlot: (cwd: string) => () => void;
	applyToolGating: (session: AgentSession, preset?: string) => void;
	selectAgentPreset: (preset: string) => Promise<void>;
	setConversationIndependent: (id: string, independent: boolean) => void;
	restoreKeyForModel: (modelId: string, cwd: string) => Promise<void>;
	restoreProjectModelForCwd: (cwd: string) => Promise<void>;
	applySessionModel: (session: AgentSession, model: Parameters<AgentSession["setModel"]>[0]) => Promise<void>;
	newChatThinkingLevel: (session: AgentSession) => string | undefined;
	botFallbackModel: (cwd?: string) => string | undefined;
	clearConversationToolStates: (conv: Conversation) => void;
	releaseConversationClaims: (conv: Conversation) => void;
	danglingCauseFor: (file: string | undefined) => DanglingCause;
	transcriptRepairNotices: (
		repair: SessionFileRepair,
	) => Array<{ type: "notice"; level: "warning"; text: string; textEn: string }>;
	subagentAtDepthLimit: (parentId: string | undefined) => boolean;
	parentExecutionKey: (child: Conversation) => string | undefined;
}

/** 强制重置当前对话：重建 runtime、修复转录并处理失败回退 */
export async function runPiPerformForceResetConversation(
	deps: PiSessionCreateDeps,
	conv: Conversation,
	reason: string,
	expectedRuntime: AgentSessionRuntime,
): Promise<void> {
	const current = () => deps.convs.get(conv.id) === conv && conv.runtime === expectedRuntime;
	if (!current()) return;
	agentLog.warn("conversation_force_reset", { convId: conv.id, reason });
	finishTurnTiming(conv);
	const ownFile = (() => {
		try {
			const f = conv.session.sessionFile;
			return typeof f === "string" && f ? f : undefined;
		} catch {
			return undefined;
		}
	})();
	let oldDisposed = false;
	const sessionBaseDir = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, conv.cwd);
	try {
		conv.unsubscribe?.();
		conv.unsubscribe = undefined;
		deps.clearConversationToolStates(conv);
		conv.pluginRunId = undefined;
		conv.pendingPluginRunId = undefined;
		disposeEvalSession(conv.id);
		await expectedRuntime.dispose();
		oldDisposed = true;
		if (!current()) return;
		deps.releaseConversationClaims(conv);
		let healedCount = 0;
		if (ownFile && existsSync(ownFile)) {
			try {
				const n = healDanglingToolCallFile(ownFile, deps.danglingCauseFor(ownFile));
				if (n > 0) healedCount = n;
			} catch {}
		}
		const opened = await deps.openManagerAndRuntime(
			() => {
				if (ownFile && existsSync(ownFile)) {
					assertSupportedTranscriptVersion(ownFile);
					return SessionManager.open(ownFile);
				}
				return conv.isEphemeral ? SessionManager.inMemory(sessionBaseDir) : SessionManager.create(sessionBaseDir);
			},
			(m) =>
				createAgentSessionRuntime(
					deps.makeRuntimeFactory(
						conv.terminals,
						conv.subagentTemplate,
						conv.id,
						undefined,
						undefined,
						conv.isSubagent && deps.subagentAtDepthLimit(deps.parentExecutionKey(conv)),
					),
					{
						cwd: sessionBaseDir,
						agentDir: deps.agentDir,
						sessionManager: m,
					},
				),
			async () => (ownFile && existsSync(ownFile) ? ownFile : undefined),
		);
		const runtime = opened.runtime;
		if (!current()) {
			try {
				await runtime.dispose();
			} catch {}
			return;
		}
		if (opened.repair) {
			for (const n of deps.transcriptRepairNotices(opened.repair)) deps.emit(n);
		}
		conv.runtime = runtime;
		if (healedCount > 0) {
			deps.emit({
				type: "notice",
				level: "warning",
				text: `上次运行被强制终止，${healedCount} 个无结果的工具调用已自动填入合成结果（转录链已修复）。建议检查任务状态，必要时重新执行该工具。`,
				textEn: `The last run was force-terminated; ${healedCount} tool call(s) without results were filled with synthetic results (transcript healed). Verify task state and re-run the tool if needed.`,
			});
		}
		try {
			const msgs = conv.session.agent.state.messages as unknown[];
			const still = Array.isArray(msgs) ? findDanglingToolCalls(msgs) : [];
			if (still.length > 0) conv.transcriptBlocked = true;
			else conv.transcriptBlocked = false;
		} catch {}
		deps.emit({
			type: "notice",
			level: "warning",
			text: reason,
			textEn: `${reason} (forced reset: run did not terminate)`,
		});
		await deps.bindSession(conv);
		deps.emitConversations();
		void deps.pushSlashCommands();
	} catch (err) {
		agentLog.error("conversation_force_reset_failed", { convId: conv.id, err });
		let recovered = false;
		// 旧 runtime 已退役但新 runtime 未就绪（或新 runtime bindSession 失败）时，绝不能留在已 dispose 或半绑定状态
		const convStillOwned = () => !deps.isDisposed() && deps.convs.get(conv.id) === conv;
		if (oldDisposed && convStillOwned()) {
			// 若主路径已替换成新 runtime 但 bindSession 失败，先释放该半绑定 runtime
			if (conv.runtime !== expectedRuntime) {
				await conv.runtime.dispose().catch(() => {});
			}
			let fallbackRuntime: AgentSessionRuntime | null = null;
			try {
				fallbackRuntime = await createAgentSessionRuntime(
					deps.makeRuntimeFactory(
						conv.terminals,
						conv.subagentTemplate,
						conv.id,
						undefined,
						undefined,
						conv.isSubagent && deps.subagentAtDepthLimit(deps.parentExecutionKey(conv)),
					),
					{
						cwd: sessionBaseDir,
						agentDir: deps.agentDir,
						sessionManager: SessionManager.inMemory(sessionBaseDir),
					},
				);
				if (convStillOwned()) {
					conv.runtime = fallbackRuntime;
					conv.isEphemeral = true;
					conv.transcriptBlocked = false;
					await deps.bindSession(conv);
					recovered = true;
				} else {
					await fallbackRuntime.dispose().catch(() => {});
				}
			} catch (fallbackErr) {
				agentLog.error("conversation_force_reset_fallback_failed", { convId: conv.id, err: fallbackErr });
				if (fallbackRuntime) {
					await fallbackRuntime.dispose().catch(() => {});
				}
				if (convStillOwned()) {
					// 切换到其他存活非子代理会话（若存在），再走完整 removeConversation 清理所有资源/观察者/终端
					const nextId =
						[...deps.convs.values()].find((c) => c.id !== conv.id && !c.isSubagent)?.id ??
						[...deps.convs.keys()].find((id) => id !== conv.id);
					if (deps.activeId === conv.id) {
						deps.setActiveId(nextId ?? "");
					}
					deps.removeConversation(conv.id, true);
					if (!deps.activeId && !deps.isDisposed()) {
						deps.convs.delete(conv.id);
						try {
							await deps.newChat(undefined, true);
						} catch {}
					}
				}
			}
			deps.emitConversations();
		}
		deps.emit({
			type: "notice",
			level: "error",
			text: recovered
				? `强制中断后无法重开原会话，已切回临时安全会话：${(err as Error).message}`
				: `强制中断失败：${(err as Error).message}`,
			textEn: recovered
				? `Force-stop could not reopen the original session; switched to a temporary safe session: ${(err as Error).message}`
				: `Force-stop failed: ${(err as Error).message}`,
		});
	}
}

/** 新建对话：复用空白会话或创建新 runtime，含 Bot 私聊、模型恢复与失败回滚 */
export async function runPiNewChat(
	deps: PiSessionCreateDeps,
	_preset?: string,
	ephemeral?: boolean,
	onReady?: (id: string) => void,
	independent = true,
	botId?: string,
	allowedTools?: string[],
): Promise<boolean> {
	if (deps.quiesceBlocked()) return false;
	const normalizedAllowedTools = normalizeSessionAllowedTools(allowedTools);
	// 私聊 = 普通对话 + Bot 身份：先把常驻能力建好，建会话时按 Bot 的目录/模型/工具/prompt 走。
	const botChat = botId ? await createBotChatCapability(botId) : undefined;
	if (botId && !botChat) {
		deps.emit({
			type: "notice",
			level: "error",
			text: "这个智能体已不可用（被删除或停用），请到设备中心确认后再试。",
			textEn: "This agent is unavailable (deleted or disabled). Check the device center and retry.",
		});
		return false;
	}
	// Bot 没配模型时用本机默认模型（与无头设备任务一致：`captureModel` 只认第一次传入的兜底值）。
	// 兜底再退到"当前会话正在用的模型"：没设默认模型的客户端否则会直接抛错，且没人接。
	if (botChat) {
		try {
			botChat.capability.captureModel(deps.botFallbackModel(botChat.bot.cwd));
		} catch (error) {
			deps.emit({
				type: "notice",
				level: "error",
				text: `无法创建私聊：${(error as Error).message}。请先选择一个模型，或到设备中心给这个智能体配置模型。`,
				textEn: `Could not start the private chat: ${(error as Error).message}. Pick a model first, or set one for this agent in the device center.`,
			});
			return false;
		}
	}
	const sameBotChat = (c: Conversation | undefined) => !!botChat && c?.botId === botChat.bot.id;
	const isBlank = (c: Conversation): boolean => {
		if (c.transferring || c.nativeCli) return false;
		try {
			const hasPlan = (deps.planManager.getPlan(c.id)?.steps.length ?? 0) > 0;
			return c.session.getSessionStats().totalMessages === 0 && c.terminals.list().length === 0 && !hasPlan;
		} catch {
			return false;
		}
	};
	const active = deps.convs.get(deps.activeId);
	const reuseActive = botChat ? sameBotChat(active) : !active?.botId;
	if (!ephemeral && active && !active.transferring && isBlank(active) && reuseActive) {
		// 复用空白会话时按本次请求重置会话级工具白名单，避免与上一次会话串权
		active.sessionAllowedTools = normalizedAllowedTools;
		if (_preset) await deps.selectAgentPreset(_preset);
		else {
			deps.applyToolGating(active.session, active.agentPreset);
			deps.pushSettings();
			deps.flushSnapshot();
		}
		deps.setConversationIndependent(active.id, independent);
		onReady?.(active.id);
		return true;
	}
	if (!ephemeral) {
		for (const conv of deps.convs.values()) {
			if (conv.id === deps.activeId || conv.transferring) continue;
			if (botChat ? conv.botId !== botChat.bot.id : !!conv.botId) continue;
			if (isBlank(conv)) {
				conv.sessionAllowedTools = normalizedAllowedTools;
				await deps.switchConversation(conv.id);
				if (_preset) await deps.selectAgentPreset(_preset);
				else {
					deps.applyToolGating(conv.session, conv.agentPreset);
					deps.flushSnapshot();
				}
				deps.setConversationIndependent(conv.id, independent);
				onReady?.(conv.id);
				return true;
			}
		}
	}
	if (!ephemeral) {
		deps.makeRoomForConversation(deps.cwd, 1);
		const openInProject = deps.countOpenConversations(deps.cwd);
		const maxOpenConversations = getMaxOpenConversations();
		if (openInProject >= maxOpenConversations) {
			const notice = deps.maxOpenConversationsNotice(maxOpenConversations);
			deps.emit({
				type: "notice",
				level: "warning",
				text: notice.text,
				textEn: notice.textEn,
			});
			return false;
		}
	}
	const releaseSlot = ephemeral ? undefined : deps.reserveConversationSlot(deps.cwd);
	const displaced = deps.displaceActive();
	const prevModel = deps.getActiveConv().session.agent.state.model ?? null;
	const rememberedNewChatId = !botChat ? deps.stateStore?.getNewChatModel("pi") : undefined;
	let preferredNewChatModel: typeof prevModel | undefined;
	if (rememberedNewChatId) {
		const slash = rememberedNewChatId.indexOf("/");
		if (slash > 0 && slash < rememberedNewChatId.length - 1) {
			preferredNewChatModel =
				deps
					.getRuntime()
					.services.modelRuntime.getModel(rememberedNewChatId.slice(0, slash), rememberedNewChatId.slice(slash + 1)) ??
				undefined;
		}
	}
	const baseModel = preferredNewChatModel ?? prevModel;
	let ready = false;
	try {
		const conversationId = deps.nextConversationId();
		const terminals = deps.makeTerminalManager(conversationId, deps.cwd);
		const sessionBaseDir = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, deps.cwd);
		deps.emit({
			type: "transition_progress",
			kind: "new_chat",
			target: deps.cwd,
			phase: "runtime",
			progress: 45,
			text: "正在初始化新对话环境…",
			textEn: "Initializing new chat runtime…",
		});
		await new Promise<void>((r) => setImmediate(r));
		let sessionManager: SessionManager;
		if (ephemeral) {
			sessionManager = SessionManager.inMemory(sessionBaseDir);
			const ephemeralDir = join(deps.agentDir, "ephemeral-sessions", conversationId);
			try {
				mkdirSync(ephemeralDir, { recursive: true });
				(sessionManager as unknown as { sessionDir: string }).sessionDir = ephemeralDir;
			} catch {}
		} else if (botChat) {
			// Bot 私聊的转录落在 bot 自己的目录里：与普通会话历史分开，下次点这个 Bot 就回到这一份。
			sessionManager = SessionManager.create(sessionBaseDir, botChatSessionDir(deps.agentDir, botChat.bot.id));
		} else {
			sessionManager = SessionManager.create(sessionBaseDir);
		}
		if (botChat) deps.pendingBotChat.set(conversationId, botChat.capability);
		const runtime = await createAgentSessionRuntime(
			deps.makeRuntimeFactory(
				terminals,
				undefined,
				conversationId,
				baseModel ?? undefined,
				botChat ? undefined : _preset,
			),
			{
				cwd: sessionBaseDir,
				agentDir: deps.agentDir,
				sessionManager,
			},
		);
		const conv = deps.makeConversation(runtime, conversationId, terminals);
		conv.cwd = deps.cwd;
		conv.independent = independent;
		if (botChat) {
			conv.bot = botChat.capability;
			conv.botId = botChat.bot.id;
			conv.botName = botChat.bot.name;
			deps.pendingBotChat.delete(conversationId);
		}
		conv.session.sessionManager.appendCustomEntry("webui/independent", { independent });
		if (ephemeral) conv.isEphemeral = true;
		if (_preset) {
			const hit = PI_AGENT_PRESETS.find((p) => p.id === _preset);
			if (hit) conv.agentPreset = hit.id;
		}
		conv.sessionAllowedTools = normalizedAllowedTools;
		const prevActiveId = deps.activeId;
		deps.convs.set(conv.id, conv);
		deps.setActiveId(conv.id);
		// 必须在 conv 注册进 convs 后再门控：applyToolGating 通过 convOfSession 查 conv 读取白名单
		deps.applyToolGating(conv.session, conv.agentPreset);
		try {
			if (_preset && conv.agentPreset !== (deps.settingsSvc.current.defaultAgentPreset ?? "standard")) {
				try {
					await conv.session.resourceLoader.reload();
				} catch {}
			}
			await deps.bindSession(conv);
		} catch (bindErr) {
			// bindSession 失败时回滚新会话与 activeId 并释放资源，避免留下半初始化僵尸会话
			if (deps.convs.get(conv.id) === conv) deps.convs.delete(conv.id);
			if (deps.activeId === conv.id && prevActiveId && deps.convs.has(prevActiveId)) {
				deps.setActiveId(prevActiveId);
			}
			conv.terminals.killAll();
			await conv.runtime.dispose().catch(() => {});
			throw bindErr;
		}
		if (displaced) deps.removeConversation(displaced.id);
		deps.invalidateSessionInfos();
		let modelRestored = !!deps.getSession().model;
		if (!modelRestored && baseModel && deps.hasSharedModelRuntime()) {
			try {
				const p = (baseModel as unknown as { provider: string }).provider;
				const mid = `${p}/${(baseModel as unknown as { id: string }).id}`;
				await deps.restoreKeyForModel(mid, deps.cwd);
				await deps.applySessionModel(deps.getSession(), baseModel);
				modelRestored = true;
			} catch (err) {
				agentLog.warn("model_restore_failed", { cwd: deps.cwd, err });
			}
		}
		if (!modelRestored) {
			try {
				await deps.restoreProjectModelForCwd(deps.cwd);
			} catch (err) {
				agentLog.warn("model_restore_failed", { cwd: deps.cwd, err });
			}
		}
		// 新会话的思考强度走全局记忆（按模型 → 全局默认），不再继承上一条会话的档位：
		// 继承会把「上次在哪个目录/哪条会话里选的档位」带进新会话，表现成思考强度随工作目录漂移。
		const newChatThinking = deps.newChatThinkingLevel(deps.getSession());
		if (newChatThinking) {
			try {
				deps.getSession().setThinkingLevel(newChatThinking as Parameters<AgentSession["setThinkingLevel"]>[0]);
			} catch {}
		}
		deps.emitConversations();
		deps.goalSvc.emitGoalStatus();
		deps.pushTerminals();
		void deps.pushSlashCommands();
		deps.notifyConversationChanged();
		deps.pushSettings();
		deps.emit({
			type: "transition_progress",
			kind: "new_chat",
			target: deps.cwd,
			phase: "done",
			progress: 100,
			text: "新对话已就绪",
			textEn: "New chat ready",
		});
		if (deps.activeId !== conv.id) return false;
		agentLog.info("conversation_created", {
			convId: conv.id,
			cwd: deps.cwd,
			ephemeral: Boolean(ephemeral),
			independent,
		});
		onReady?.(conv.id);
		ready = true;
	} catch (err) {
		agentLog.error("conversation_create_failed", { cwd: deps.cwd, err });
		deps.emit({
			type: "transition_progress",
			kind: "new_chat",
			target: deps.cwd,
			phase: "error",
			progress: 100,
			text: `新建对话失败：${(err as Error).message}`,
			textEn: `Failed to create chat: ${(err as Error).message}`,
		});
		deps.emit({
			type: "notice",
			level: "error",
			text: `新建对话失败：${(err as Error).message}`,
			textEn: `Failed to create chat: ${(err as Error).message}`,
		});
	} finally {
		releaseSlot?.();
	}
	deps.flushSnapshot();
	return ready;
}
