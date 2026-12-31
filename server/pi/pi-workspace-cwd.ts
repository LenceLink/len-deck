/**
 * Pi 引擎 Layer 2：工作区切换（setCwd）、沙盒生命周期协调与模型列表查询模块。
 * 职责：承载 runPiSetCwd、runPiCoordinateSandboxLifecycle、runPiListModels。
 * 严禁反向导入 server/agent-service.ts。
 */
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
	createAgentSessionRuntime,
	resolveModelScopeWithDiagnostics,
	SessionManager,
	type AgentSession,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import type { Conversation, SessionOwnerInfo } from "../contracts/agent-contracts.js";
import type { ServerMessage } from "../protocol.js";
import type { ClientStateStore } from "../client-state.js";
import type { TerminalManager } from "../terminals.js";
import type { SandboxManager } from "../sandbox-service.js";
import type { ModelAdminService } from "../model-admin.js";
import type { GoalConversation } from "../goal-service.js";
import { MACHINE_ROOT } from "../files-service.js";
import { isRemoteWorkspaceUri, resolveWorkspaceSessionDir } from "../remote-ssh-service.js";
import { resolveCwdTarget } from "../process-utils.js";
import { findMostRecentSessionFileFast } from "../session-parser.js";
import { filterEnabledModels } from "../model-resolver.js";
import { isSameOrSubpath } from "../sandbox-service.js";
import { disposeEvalSession } from "../eval-tool.js";
import { createLogger } from "../logger.js";

const agentLog = createLogger("agent");

/** 沙盒协调期间可操作的会话宿主最小视图（避免反向引用 ClientSession 类型） */
export interface PiSandboxOwnerLike {
	cwd: string;
	activeId: string;
	sandboxes: SandboxManager;
	userTerminals?: { list: () => Array<{ id: string; cwd: string }>; kill: (id: string) => void };
	convs: Map<string, Conversation>;
	settlePendingsForConv: (convId: string) => void;
	clearConversationToolStates: (conv: Conversation) => void;
	notifyGoalConversationRemoved: (conv: GoalConversation) => void;
	removeConversation: (id: string, force?: boolean) => void;
	setCwd: (newCwd: string) => Promise<void>;
}

/** 工作区切换与模型列表依赖接口 */
export interface PiWorkspaceCwdDeps {
	agentDir: string;
	stateStore: ClientStateStore;
	sandboxes: SandboxManager;
	modelAdmin: ModelAdminService;
	convs: Map<string, Conversation>;
	isDisposed: () => boolean;
	isBotExecution: () => boolean;
	getCwd: () => string;
	setCwdField: (abs: string) => void;
	getActiveId: () => string;
	setActiveId: (id: string) => void;
	getActiveConv: () => Conversation;
	getSession: () => AgentSession;
	getRuntime: () => AgentSessionRuntime;
	getOpenRecentOnSwitch: () => boolean;
	isSessionsRequested: () => boolean;
	unwatchGit: () => void;
	emit: (msg: ServerMessage) => void;
	flushSnapshot: (forceFull?: boolean) => void;
	displaceActive: () => Conversation | null | undefined;
	removeConversation: (id: string, force?: boolean) => void;
	loadSessionInfos: (cwd: string, opts?: { listOnly?: boolean }) => Promise<unknown>;
	listExternalRunning: () => unknown[];
	findSessionOwner: (path: string) => SessionOwnerInfo | null;
	nextConversationId: () => string;
	makeTerminalManager: (conversationId: string, cwd: string) => TerminalManager;
	makeRuntimeFactory: (
		terminals: TerminalManager,
		apply: undefined,
		ownerId: string,
	) => CreateAgentSessionRuntimeFactory;
	openManagerAndRuntime: (
		openManager: () => SessionManager,
		createRuntime: (m: SessionManager) => Promise<AgentSessionRuntime>,
		resolveTargetFile: () => Promise<string | undefined>,
		onManagerOpened?: (m: SessionManager) => Promise<void>,
	) => Promise<{ runtime: AgentSessionRuntime; repair?: unknown }>;
	extractTranscriptPreview: (m: SessionManager, limit: number) => { totalMessages: number; previewMessages: unknown[] };
	transcriptRepairNotices: (repair: any) => ServerMessage[];
	makeConversation: (runtime: AgentSessionRuntime, id: string, terminals: TerminalManager) => Conversation;
	noticeInterruptedCompaction: (conv: Conversation) => void;
	bindSession: (conv: Conversation) => Promise<void>;
	applyToolGating: (session: AgentSession, preset?: string) => void;
	pushTerminals: () => void;
	restoreProjectProviderKeysForCwd: (cwd: string) => Promise<void>;
	restoreProjectModelForCwd: (cwd: string) => Promise<void>;
	applyCwdSideEffects: (abs: string) => void;
	refreshWebUi: () => void;
	emitConversations: () => void;
	emitGoalStatus: () => void;
	pushSlashCommands: () => Promise<void>;
	notifyConversationChanged: () => void;
	pushSettings: () => void;
	refreshWorktreeInfo: () => Promise<void>;
	allSandboxOwners: () => PiSandboxOwnerLike[];
}

export async function runPiSetCwd(
	deps: PiWorkspaceCwdDeps,
	newCwd: string,
	options?: { forBotChat?: boolean; forNewChat?: boolean },
): Promise<void> {
	if (deps.isBotExecution()) throw new Error("Bot cwd is fixed");
	try {
		deps.unwatchGit();
		const trimmed = newCwd.trim();
		if (trimmed === MACHINE_ROOT) {
			deps.emit({
				type: "notice",
				level: "warning",
				text: "请选择一个具体目录作为工作目录（此电脑本身不是目录）",
				textEn: "Pick a concrete directory as the workspace (This PC itself is not a directory)",
			});
			return;
		}
		const isRemote = isRemoteWorkspaceUri(trimmed);
		let abs: string;
		let sessionBaseDir: string;
		if (isRemote) {
			abs = trimmed;
			sessionBaseDir = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, abs);
		} else {
			const baseForResolve = isRemoteWorkspaceUri(deps.getCwd()) ? homedir() : deps.getCwd();
			abs = resolveCwdTarget(trimmed, baseForResolve);
			const st = await stat(abs);
			if (!st.isDirectory()) {
				throw new Error("路径不是目录");
			}
			sessionBaseDir = abs;
		}
		if (abs === deps.getCwd()) {
			deps.emit({
				type: "notice",
				level: "info",
				text: `已在工作目录：${abs}`,
				textEn: `Already in directory: ${abs}`,
			});
			deps.flushSnapshot();
			return;
		}

		const displaced = deps.displaceActive();
		const forNewChat = options?.forNewChat === true;
		const openRecent = options?.forBotChat === true || forNewChat ? false : deps.getOpenRecentOnSwitch();

		let target: Conversation | undefined;
		if (openRecent) {
			for (const c of deps.convs.values()) {
				if (c.cwd === abs && (!target || c.lastActiveAt > target.lastActiveAt)) {
					target = c;
				}
			}
		}

		if (target) {
			deps.setActiveId(target.id);
			if (displaced) deps.removeConversation(displaced.id);
		} else {
			if (!forNewChat) {
				deps.emit({
					type: "transition_progress",
					kind: "cwd",
					target: abs,
					phase: "fs",
					progress: 28,
					text: openRecent ? `正在同步目录与检查最近会话：${abs}` : `正在切换工作目录：${abs}`,
					textEn: openRecent ? `Validating workspace & checking recent session: ${abs}` : `Switching workspace: ${abs}`,
				});
				await new Promise<void>((r) => setImmediate(r));
			}
			if (deps.isSessionsRequested()) {
				void deps.loadSessionInfos(abs, { listOnly: true }).catch(() => {});
			}
			let resumeSkipped: SessionOwnerInfo | null = null;
			if (openRecent && deps.listExternalRunning().length > 0) {
				try {
					const recentPath = await findMostRecentSessionFileFast(sessionBaseDir, abs);
					const recent = recentPath ? resolve(recentPath) : undefined;
					const owner = recent ? deps.findSessionOwner(recent) : null;
					if (owner && (owner.connected || owner.isStreaming)) {
						resumeSkipped = owner;
					}
				} catch {}
			}
			const conversationId = deps.nextConversationId();
			const terminals = deps.makeTerminalManager(conversationId, abs);
			const opened = await deps.openManagerAndRuntime(
				() =>
					resumeSkipped || !openRecent
						? SessionManager.create(sessionBaseDir)
						: SessionManager.continueRecent(sessionBaseDir),
				(m) =>
					createAgentSessionRuntime(deps.makeRuntimeFactory(terminals, undefined, conversationId), {
						cwd: sessionBaseDir,
						agentDir: deps.agentDir,
						sessionManager: m,
					}),
				() => findMostRecentSessionFileFast(sessionBaseDir, abs),
				async (m) => {
					const { totalMessages, previewMessages } = deps.extractTranscriptPreview(m, 16);
					deps.emit({
						type: "transition_progress",
						kind: "cwd",
						target: abs,
						phase: "transcript",
						progress: 64,
						text:
							totalMessages > 0
								? `已流式载入最近会话（${totalMessages} 条消息），正在挂载智能体与工具…`
								: `工作区会话已就绪，正在挂载智能体与工具…`,
						textEn:
							totalMessages > 0
								? `Streamed recent session (${totalMessages} messages), mounting agent & tools…`
								: `Workspace session ready, mounting agent & tools…`,
						totalMessages,
						...(previewMessages.length > 0 ? { previewMessages: previewMessages as never } : {}),
					});
					await new Promise<void>((r) => setImmediate(r));
				},
			);
			const newRuntime = opened.runtime;
			if (opened.repair) {
				for (const n of deps.transcriptRepairNotices(opened.repair)) deps.emit(n);
			}
			const conv = deps.makeConversation(newRuntime, conversationId, terminals);
			conv.cwd = abs;
			const prevActiveId = deps.getActiveId();
			deps.convs.set(conv.id, conv);
			deps.setActiveId(conv.id);
			deps.noticeInterruptedCompaction(conv);
			try {
				await deps.bindSession(conv);
			} catch (bindErr) {
				if (deps.convs.get(conv.id) === conv) deps.convs.delete(conv.id);
				if (deps.getActiveId() === conv.id && prevActiveId && deps.convs.has(prevActiveId)) {
					deps.setActiveId(prevActiveId);
				}
				conv.terminals.killAll();
				await conv.runtime.dispose().catch(() => {});
				throw bindErr;
			}
			if (displaced) deps.removeConversation(displaced.id);
			for (const d of newRuntime.diagnostics) {
				if (d.type !== "info") {
					deps.emit({ type: "notice", level: d.type, text: d.message, textEn: d.message });
				}
			}
			deps.applyToolGating(conv.session, conv.agentPreset);
			if (resumeSkipped && openRecent) {
				deps.emit(
					resumeSkipped.isStreaming
						? {
								type: "notice",
								level: "info",
								text: `该项目最近的对话「${resumeSkipped.title}」正在另一处运行，为你停在了新对话 —— 直接打开会造出第二个写者。左栏「运行的对话」里能看到它（标着“另一处”），等它跑完再打开。`,
								textEn: `The most recent conversation ("${resumeSkipped.title}") is running in another window, so you landed on a new chat instead — opening it here would create a second writer. It is listed under Running chats (tagged "Elsewhere"); open it after it finishes.`,
							}
						: {
								type: "notice",
								level: "info",
								text: `该项目最近的对话「${resumeSkipped.title}」在另一处开着（当前空闲），为你停在了空白新对话 —— 可在左栏「运行的对话」里把它过户过来继续看，或从历史对话里打开（只留一处发送消息，否则历史分叉）。`,
								textEn: `The most recent conversation ("${resumeSkipped.title}") is still open in another window (currently idle), so you landed on a blank chat instead — take it over from Running chats (tagged "Elsewhere") or reopen it from History (send new messages from only one place, or the history will fork).`,
							},
				);
			}
		}

		deps.pushTerminals();
		const activeConv = deps.getActiveConv();
		activeConv.promptedSinceActive = false;
		activeConv.lastActiveAt = Date.now();
		deps.setCwdField(abs);
		if (!forNewChat) {
			const convId = deps.getActiveId();
			void (async () => {
				try {
					await deps.restoreProjectProviderKeysForCwd(abs);
					if (deps.isDisposed() || deps.getActiveId() !== convId || deps.getCwd() !== abs) return;
					await deps.restoreProjectModelForCwd(abs);
					if (deps.isDisposed() || deps.getActiveId() !== convId || deps.getCwd() !== abs) return;
					deps.flushSnapshot();
				} catch (err) {
					agentLog.warn("project_restore_failed", { convId, cwd: abs, err });
				}
			})();
		}
		deps.applyCwdSideEffects(abs);
		deps.refreshWebUi();
		deps.emitConversations();
		deps.emitGoalStatus();
		void deps.pushSlashCommands();
		if (!forNewChat) {
			deps.emit({
				type: "transition_progress",
				kind: "cwd",
				target: abs,
				phase: "done",
				progress: 100,
				text: `已切换到工作目录：${abs}`,
				textEn: `Switched to directory: ${abs}`,
			});
		}
		deps.notifyConversationChanged();
		deps.pushSettings();
		void deps.refreshWorktreeInfo();
		agentLog.info("workspace_switch", { cwd: abs, forNewChat });
	} catch (err) {
		agentLog.warn("workspace_switch_failed", { target: newCwd.trim(), err });
		deps.emit({
			type: "transition_progress",
			kind: "cwd",
			target: newCwd.trim(),
			phase: "error",
			progress: 100,
			text: `切换工作目录失败：${(err as Error).message}`,
			textEn: `Failed to switch directory: ${(err as Error).message}`,
		});
		deps.emit({
			type: "notice",
			level: "error",
			text: `切换工作目录失败：${(err as Error).message}`,
			textEn: `Failed to switch directory: ${(err as Error).message}`,
		});
	}
	deps.flushSnapshot();
}

export async function runPiCoordinateSandboxLifecycle<T extends "reset" | "destroy" | "apply">(
	deps: PiWorkspaceCwdDeps,
	target: string,
	action: T,
	expectedRevision?: string,
): Promise<
	T extends "reset"
		? Awaited<ReturnType<SandboxManager["reset"]>>
		: T extends "destroy"
			? Awaited<ReturnType<SandboxManager["destroy"]>>
			: Awaited<ReturnType<SandboxManager["applyToSource"]>>
> {
	const restoreOwners: Array<{ owner: PiSandboxOwnerLike; cwd: string }> = [];
	const outcome = await deps.sandboxes.withLifecycle(target, async (info, lifecycle) => {
		const owners = deps.allSandboxOwners();
		for (const owner of owners) {
			if (owner.sandboxes.sandboxesRoot !== deps.sandboxes.sandboxesRoot) continue;
			for (const terminal of owner.userTerminals?.list() ?? []) {
				if (isSameOrSubpath(terminal.cwd, info.path)) owner.userTerminals?.kill(terminal.id);
			}
			const conversations = [...owner.convs.values()].filter((conv) => isSameOrSubpath(conv.cwd, info.path));
			for (const conv of conversations) {
				conv.activePromptAc?.abort();
				owner.settlePendingsForConv(conv.id);
				conv.terminals.killAll();
				owner.clearConversationToolStates(conv);
				owner.notifyGoalConversationRemoved(conv as unknown as GoalConversation);
				await conv.session.abort();
				await conv.runtime.dispose();
				conv.unsubscribe?.();
				conv.unsubscribe = undefined;
				disposeEvalSession(conv.id);
				conv.promptInFlight = false;
				if (owner.activeId === conv.id) owner.activeId = "";
				owner.removeConversation(conv.id, true);
			}
			if (isSameOrSubpath(owner.cwd, info.path)) {
				const previousCwd = owner.cwd;
				await owner.setCwd(info.sourcePath && existsSync(info.sourcePath) ? info.sourcePath : homedir());
				if (isSameOrSubpath(owner.cwd, info.path)) {
					throw new Error("Failed to move sandbox owner to a safe workspace");
				}
				if (action !== "destroy") restoreOwners.push({ owner, cwd: previousCwd });
			}
		}
		const result =
			action === "reset"
				? await lifecycle.reset()
				: action === "destroy"
					? await lifecycle.destroy()
					: await lifecycle.applyToSource(expectedRevision);
		return result as never;
	});
	for (const { owner, cwd } of restoreOwners) await owner.setCwd(cwd);
	return outcome;
}

export async function runPiListModels(deps: PiWorkspaceCwdDeps): Promise<void> {
	try {
		const mr = deps.getRuntime().services.modelRuntime;
		await mr.refresh({ allowNetwork: true, signal: AbortSignal.timeout(15_000) }).catch(() => {});
		const available = filterEnabledModels(await mr.getAvailable(), deps.agentDir);

		let enabledSet: Set<string> | null = null;
		try {
			const sm = deps.getSession()?.settingsManager ?? (deps.getRuntime() as any)?.services?.settingsManager;
			const patterns = sm?.getEnabledModels?.();
			if (Array.isArray(patterns) && patterns.length > 0 && typeof resolveModelScopeWithDiagnostics === "function") {
				const { scopedModels } = await resolveModelScopeWithDiagnostics(patterns, mr);
				enabledSet = new Set(scopedModels.map((s) => `${s.model.provider}/${s.model.id}`));
			}
		} catch {}

		const creditsMap = deps.modelAdmin.getModelCreditsMap();
		const models = available.map((m) => {
			const fullId = `${m.provider}/${m.id}`;
			const credits = creditsMap.get(fullId);
			return {
				id: fullId,
				name: m.name.replace(/\s*\(new\)$/i, "").trim(),
				provider: m.provider,
				reasoning: m.reasoning,
				vision: m.input?.includes("image") ?? false,
				...(enabledSet ? { enabled: enabledSet.has(fullId) } : {}),
				...(credits ? { credits } : {}),
			};
		});
		deps.emit({ type: "models", models });
		void deps.restoreProjectModelForCwd(deps.getCwd());
	} catch (err) {
		deps.emit({
			type: "notice",
			level: "error",
			text: `获取模型列表失败：${(err as Error).message}`,
			textEn: `Failed to fetch model list: ${(err as Error).message}`,
		});
	}
}
