/**
 * Pi 会话分支派生、回滚与消息编辑/删除协调器（Layer 2）。
 *
 * 承载 `forkSession`、`rollbackSession`、`deleteMessage` 与 `editMessage` 完整流程。
 */

import { existsSync, rmSync } from "node:fs";
import {
	createAgentSessionRuntime,
	SessionManager,
	type AgentSession,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { getMaxOpenConversations } from "../agent-formatters.js";
import { findTurnBaseEntryId } from "../attachments.js";
import type { ClientStateStore } from "../client-state.js";
import { copyContextEvidence, removeContextEvidence } from "../context-evidence.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { clearFullHistoryCache } from "../full-history.js";
import { createLogger } from "../logger.js";
import type { PromptAttachment, ServerMessage } from "../protocol.js";
import { resolveWorkspaceSessionDir } from "../remote-ssh-service.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import { calibrateSessionLeaf } from "../session-branch.js";
import { assertSupportedTranscriptVersion } from "../session-open.js";
import type { TerminalManager } from "../terminals.js";
import { findMatchingWorkspaceSnapshot, restoreWorkspaceSnapshot } from "../workspace-snapshot.js";
export { runPiDeleteMessage } from "./pi-session-ops.js";

const agentLog = createLogger("agent");

/** 会话分支/回滚/消息编辑依赖接口 */
export interface PiSessionLifecycleDeps {
	agentDir: string;
	convs: Map<string, Conversation>;
	stateStore: ClientStateStore;
	schedulerStore?: SchedulerStore;
	getActiveId: () => string;
	setActiveId: (id: string) => void;
	getActiveConv: () => Conversation;
	getSession: () => AgentSession;
	hasSharedModelRuntime: () => boolean;
	quiesceBlocked: () => boolean;
	emit: (msg: ServerMessage) => void;
	emitPromptRejected: (conv: Conversation, clientTurnId: string | undefined, text: string) => void;
	emitConversations: () => void;
	flushSnapshot: (forceFull?: boolean) => void;
	resetSnapshotEmitter: () => void;
	incSnapshotSuppressed: () => void;
	decSnapshotSuppressed: () => void;
	resolveMessageEntry: (conv: Conversation, messageId: string) => SessionEntry | null;
	resolveUserMessageEntryId: (messageId: string, targetConversation?: Conversation) => string | null;
	visibleBranchEntries: (conv: Conversation) => SessionEntry[];
	nextConversationId: () => string;
	makeTerminalManager: (conversationId: string, cwd: string) => TerminalManager;
	makeRuntimeFactory: (
		terminals: TerminalManager,
		botOverride?: unknown,
		ownerId?: string,
		initialModel?: unknown,
	) => CreateAgentSessionRuntimeFactory;
	makeConversation: (runtime: AgentSessionRuntime, id: string, terminals: TerminalManager) => Conversation;
	displaceActive: () => Conversation | null;
	projectedOpenSlots: (cwd: string, displaced?: Conversation | null) => number;
	maxOpenConversationsNotice: (limit: number) => { text: string; textEn: string };
	bindSession: (target?: Conversation) => Promise<void>;
	removeConversation: (id: string, runtimeDisposed?: boolean) => void;
	invalidateSessionInfos: (filePath?: string) => void;
	scheduleSessionsRefresh: () => void;
	restoreKeyForModel: (modelId: string, cwd: string) => Promise<void>;
	applySessionModel: (session: AgentSession, model: unknown) => Promise<void>;
	applySessionOverrides: (conv: Conversation) => void;
	prompt: (
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		targetConversationOrTurnId?: Conversation | string,
		samplingOverrides?: unknown,
		clientTurnIdOverride?: string,
	) => Promise<void>;
}

/** 从指定消息节点派生分支会话并切换 */
export async function runPiForkSession(
	deps: PiSessionLifecycleDeps,
	messageId: string,
	position: "before" | "at" = "before",
	targetConvId?: string,
): Promise<void> {
	if (deps.quiesceBlocked()) return;
	const targetConv = (targetConvId ? deps.convs.get(targetConvId) : deps.getActiveConv()) ?? deps.getActiveConv();
	const entry = deps.resolveMessageEntry(targetConv, messageId);
	if (!entry) {
		deps.emit({
			type: "notice",
			level: "error",
			text: "找不到指定的消息节点（可能已被压缩或不在当前分支）",
			textEn: "Message node to fork from not found (may have been compacted or is on another branch)",
		});
		deps.flushSnapshot();
		return;
	}

	const targetLeafId =
		position === "at" ? entry.id : (findTurnBaseEntryId(targetConv.session.sessionManager, entry.id) ?? undefined);
	let pendingForkFile: string | undefined;
	let pendingForkRuntime: AgentSessionRuntime | undefined;
	let pendingForkTerminals: TerminalManager | undefined;
	let forkedConversationId: string | undefined;
	let forkPublished = false;
	const prevActiveId = deps.getActiveId();
	try {
		const currentSessionFile = targetConv.session.sessionFile;
		const isPersisted =
			targetConv.session.sessionManager.isPersisted() && currentSessionFile && existsSync(currentSessionFile);

		const prevModel = targetConv.session.agent.state.model ?? null;
		const prevThinking = targetConv.session.thinkingLevel ?? null;
		const conversationId = deps.nextConversationId();
		forkedConversationId = conversationId;
		const terminals = deps.makeTerminalManager(conversationId, targetConv.cwd);
		pendingForkTerminals = terminals;

		const sessionBaseDir = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, targetConv.cwd);
		let forkedManager: SessionManager;
		if (isPersisted) {
			const sessionDir = targetConv.session.sessionManager.getSessionDir();
			let forkedSessionPath: string | undefined;
			if (!targetLeafId) {
				const sm = SessionManager.create(sessionBaseDir, sessionDir);
				sm.newSession({ parentSession: currentSessionFile });
				forkedSessionPath = sm.getSessionFile();
			} else {
				assertSupportedTranscriptVersion(currentSessionFile);
				const sm = SessionManager.open(currentSessionFile, sessionDir);
				forkedSessionPath = sm.createBranchedSession(targetLeafId);
			}
			if (!forkedSessionPath) {
				throw new Error("Failed to create forked session file");
			}
			pendingForkFile = forkedSessionPath;
			await copyContextEvidence(currentSessionFile, forkedSessionPath);
			assertSupportedTranscriptVersion(forkedSessionPath);
			forkedManager = SessionManager.open(forkedSessionPath, sessionDir);
			calibrateSessionLeaf(forkedManager);
		} else {
			forkedManager = SessionManager.create(sessionBaseDir);
			if (targetLeafId) {
				const branch = targetConv.session.sessionManager.getBranch(targetLeafId);
				for (const e of branch) {
					if (e.type === "message") {
						try {
							forkedManager.appendMessage(
								(e as unknown as { message: Parameters<SessionManager["appendMessage"]>[0] }).message,
							);
						} catch {}
					}
				}
			}
		}

		const runtime = await createAgentSessionRuntime(
			deps.makeRuntimeFactory(terminals, undefined, conversationId, prevModel ?? undefined),
			{
				cwd: sessionBaseDir,
				agentDir: deps.agentDir,
				sessionManager: forkedManager,
			},
		);

		pendingForkRuntime = runtime;
		const newConv = deps.makeConversation(runtime, conversationId, terminals);
		if (targetConv.agentPreset) newConv.agentPreset = targetConv.agentPreset;
		if (targetConv.permissionPreset) newConv.permissionPreset = targetConv.permissionPreset;
		newConv.forkFrom = {
			conversationId: targetConv.id,
			messageId,
			title: targetConv.title,
		};

		const activeConv = deps.getActiveConv();
		const oldListed = activeConv.listed;
		const displaced = deps.displaceActive();
		const openInProject = deps.projectedOpenSlots(targetConv.cwd, displaced);
		const maxOpenConversations = getMaxOpenConversations();
		if (openInProject > maxOpenConversations) {
			activeConv.listed = oldListed;
			terminals.killAll();
			await runtime.dispose();
			if (pendingForkFile) {
				rmSync(pendingForkFile, { force: true });
				await removeContextEvidence(pendingForkFile);
			}
			const notice = deps.maxOpenConversationsNotice(maxOpenConversations);
			deps.emit({
				type: "notice",
				level: "warning",
				text: notice.text,
				textEn: notice.textEn,
			});
			return;
		}

		deps.convs.set(conversationId, newConv);
		deps.setActiveId(conversationId);
		await deps.bindSession();
		forkPublished = true;
		if (displaced) deps.removeConversation(displaced.id);
		deps.invalidateSessionInfos();
		deps.scheduleSessionsRefresh();

		if (prevModel && deps.hasSharedModelRuntime()) {
			try {
				const pm = prevModel as unknown as { provider: string; id: string };
				await deps.restoreKeyForModel(`${pm.provider}/${pm.id}`, targetConv.cwd);
				await deps.applySessionModel(deps.getSession(), prevModel);
			} catch {}
		}
		if (prevThinking) {
			try {
				deps.getSession().setThinkingLevel(prevThinking as Parameters<AgentSession["setThinkingLevel"]>[0]);
			} catch {}
		}

		deps.emit({
			type: "notice",
			level: "info",
			text: "🌱 已派生新分支会话并自动切换（原对话保持不变）",
			textEn: "🌱 Forked new branch session and switched to it (original preserved)",
		});
		agentLog.info("session_fork", {
			convId: forkedConversationId,
			sourceConvId: targetConv.id,
			messageId,
		});
	} catch (err) {
		agentLog.warn("session_fork_failed", { sourceConvId: targetConv.id, messageId, err });
		if (!forkPublished) {
			if (forkedConversationId) {
				deps.convs.delete(forkedConversationId);
				if (deps.getActiveId() === forkedConversationId) deps.setActiveId(prevActiveId);
			}
			await pendingForkRuntime?.dispose().catch(() => {});
			pendingForkTerminals?.killAll();
			if (pendingForkFile) {
				rmSync(pendingForkFile, { force: true });
				await removeContextEvidence(pendingForkFile).catch(() => {});
			}
		}
		deps.emit({
			type: "notice",
			level: "error",
			text: `派生分支会话失败：${(err as Error).message}`,
			textEn: `Failed to fork branch session: ${(err as Error).message}`,
		});
	}
	deps.flushSnapshot();
}

/** 回滚会话至指定消息检查点（可选联动还原工作区快照） */
export async function runPiRollbackSession(
	deps: PiSessionLifecycleDeps,
	messageId: string,
	targetConvId?: string,
	restoreWorkspace?: boolean,
): Promise<void> {
	if (deps.quiesceBlocked()) return;
	const targetConv = (targetConvId ? deps.convs.get(targetConvId) : deps.getActiveConv()) ?? deps.getActiveConv();
	const entry = deps.resolveMessageEntry(targetConv, messageId);
	if (!entry) {
		deps.emit({
			type: "notice",
			level: "error",
			text: "找不到指定的回滚检查点（可能已被压缩或不存在）",
			textEn: "Rollback checkpoint not found (may have been compacted or not exist)",
		});
		deps.flushSnapshot();
		return;
	}

	try {
		if (targetConv.session.isStreaming) {
			await targetConv.session.abort();
		}
		let sessionLenAtRollback = -1;
		try {
			sessionLenAtRollback = targetConv.session.agent.state.messages.length;
		} catch {}

		const branchBeforeRollback =
			typeof targetConv.session.sessionManager.getBranch === "function"
				? targetConv.session.sessionManager.getBranch()
				: [];
		const rollbackEntryIdx = branchBeforeRollback.findIndex((e) => e.id === entry.id);
		const discardedCompaction =
			rollbackEntryIdx >= 0 && branchBeforeRollback.slice(rollbackEntryIdx + 1).some((e) => e.type === "compaction");

		targetConv.session.sessionManager.branch(entry.id);
		clearFullHistoryCache(targetConv.session.sessionManager);
		const branchedContext = targetConv.session.sessionManager.buildSessionContext();
		targetConv.session.agent.state.messages = [...branchedContext.messages];
		if (branchedContext.thinkingLevel) {
			try {
				targetConv.session.setThinkingLevel(
					branchedContext.thinkingLevel as Parameters<AgentSession["setThinkingLevel"]>[0],
				);
			} catch {}
		}
		await targetConv.session.reload();
		clearFullHistoryCache(targetConv.session.sessionManager);

		deps.applySessionOverrides(targetConv);

		// 保留 msgIds / nextMsgId，避免截断后前置保留消息的 ID 重排导致前端整屏重挂载或旧压缩卡误跳
		targetConv.uiMessageCache.clear();
		targetConv.userSeqByTs.clear();
		targetConv.lastMessagesSig = "";
		targetConv.lastMessagesArray = [];
		targetConv.queueSteering = [];
		targetConv.queueFollowUp = [];
		targetConv.queuedSteeringEntries = [];
		targetConv.queuedFollowUpEntries = [];
		try {
			targetConv.session.clearQueue?.();
		} catch {}

		let workspaceRestored = false;
		if (restoreWorkspace) {
			if (targetConv.pendingWorkspaceSnapshot) {
				try {
					await targetConv.pendingWorkspaceSnapshot;
				} catch {}
			}
			const entryTs =
				(entry as unknown as { message?: { timestamp?: number }; timestamp?: number }).message?.timestamp ??
				(entry as unknown as { timestamp?: number }).timestamp ??
				0;

			const matched = findMatchingWorkspaceSnapshot(targetConv.workspaceSnapshots ?? [], entry.id, entryTs);

			if (matched) {
				let sessionLenNow = -1;
				try {
					sessionLenNow = targetConv.session.agent.state.messages.length;
				} catch {}
				if (sessionLenAtRollback >= 0 && sessionLenNow > sessionLenAtRollback) {
					deps.emit({
						type: "notice",
						level: "warning",
						text: "检测到回滚期间已有新对话写入，为保护新改动已跳过工作区物理文件还原（会话历史仍已回滚）。",
						textEn:
							"New messages arrived during rollback; skipped workspace file restore to protect new changes (history still rolled back).",
					});
				} else {
					const res = await restoreWorkspaceSnapshot(targetConv.cwd, matched.snapshotRef);
					if (res.success) {
						workspaceRestored = true;
					} else {
						deps.emit({
							type: "notice",
							level: "warning",
							text: `会话已回滚，但工作区物理文件还原失败：${res.error}`,
							textEn: `Session rolled back, but workspace file restore failed: ${res.error}`,
						});
					}
				}
			} else {
				deps.emit({
					type: "notice",
					level: "warning",
					text: "未找到对应检查点的工作区快照（可能非 Git 仓库或尚未记录），工作区文件未改动。",
					textEn:
						"No workspace snapshot found for this checkpoint (not a Git repo or snapshot unavailable); files left untouched.",
				});
			}
		}

		deps.emit({
			type: "notice",
			level: "info",
			text: workspaceRestored
				? discardedCompaction
					? "已回滚至选定消息，之后的压缩记录与后续内容已丢弃，工作区物理文件已联动还原至该检查点时刻。"
					: "已回滚至选定消息，工作区物理文件已联动还原至该检查点时刻。"
				: discardedCompaction
					? "已回滚至选定消息，之后的压缩记录与后续内容已丢弃，可直接继续对话。"
					: "已回滚至选定消息，后续内容已丢弃，可直接继续对话。",
			textEn: workspaceRestored
				? discardedCompaction
					? "Rolled back to selected message; later compactions and content discarded, and workspace files restored."
					: "Rolled back to selected message; workspace physical files restored to checkpoint state."
				: discardedCompaction
					? "Rolled back to selected message; later compactions and content discarded, ready to continue."
					: "Rolled back to selected message; subsequent content discarded, ready to continue.",
		});
		deps.resetSnapshotEmitter();
		agentLog.info("session_rollback", { convId: targetConv.id, messageId, workspaceRestored });
		deps.emitConversations();
		deps.flushSnapshot(true);
	} catch (err) {
		agentLog.warn("session_rollback_failed", { convId: targetConv.id, messageId, err });
		deps.emit({
			type: "notice",
			level: "error",
			text: `回滚失败：${(err as Error).message}`,
			textEn: `Rollback failed: ${(err as Error).message}`,
		});
	}
}

/** 编辑历史用户消息并原地重问 */
export async function runPiEditMessage(
	deps: PiSessionLifecycleDeps,
	messageId: string,
	text: string,
	attachments?: PromptAttachment[],
	targetConversationOrClientTurnId?: Conversation | string,
	clientTurnIdOverride?: string,
): Promise<void> {
	// 与 prompt() 同一口径：第 4 参传字符串即本轮追踪 ID，传 Conversation 才是目标会话。
	const clientTurnId =
		clientTurnIdOverride ??
		(typeof targetConversationOrClientTurnId === "string" ? targetConversationOrClientTurnId : undefined);
	const targetConversation =
		typeof targetConversationOrClientTurnId === "string" ? undefined : targetConversationOrClientTurnId;
	if (deps.quiesceBlocked()) {
		deps.emitPromptRejected(targetConversation ?? deps.getActiveConv(), clientTurnId, text);
		return;
	}
	const trimmed = text.trim();
	const hasAttachments = Boolean(attachments && attachments.length > 0);
	if (!trimmed && !hasAttachments) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: "编辑内容为空，已取消",
			textEn: "Edited content is empty — cancelled",
		});
		deps.emitPromptRejected(targetConversation ?? deps.getActiveConv(), clientTurnId, text);
		deps.flushSnapshot();
		return;
	}
	if (targetConversation && deps.convs.get(targetConversation.id) !== targetConversation)
		throw new Error("Edit conversation is no longer available");
	const entryId = targetConversation
		? deps.resolveUserMessageEntryId(messageId, targetConversation)
		: deps.resolveUserMessageEntryId(messageId);
	if (!entryId) {
		deps.emit({
			type: "notice",
			level: "error",
			text: "找不到要编辑的消息（可能已被压缩或不在当前分支）",
			textEn: "Message to edit not found (may have been compacted or is on another branch)",
		});
		deps.emitPromptRejected(targetConversation ?? deps.getActiveConv(), clientTurnId, text);
		deps.flushSnapshot();
		return;
	}
	const target = targetConversation ?? deps.getActiveConv();
	const runtime = target.runtime;
	const session = target.session;
	const sessionFile = session.sessionFile;
	const current = () =>
		deps.convs.get(target.id) === target &&
		target.runtime === runtime &&
		target.session === session &&
		runtime.session === session &&
		session.sessionFile === sessionFile;
	try {
		const prevModel = target.session.agent.state.model ?? null;
		const prevThinking = target.session.thinkingLevel ?? null;
		let suppressed = true;
		deps.incSnapshotSuppressed();
		try {
			session.clearQueue();
			target.queueSteering = [];
			target.queueFollowUp = [];
			target.queuedSteeringEntries = [];
			target.queuedFollowUpEntries = [];
			if (session.isStreaming) await session.abort();
			if (!current()) return;
			const manager = session.sessionManager;
			const baseEntryId = findTurnBaseEntryId(manager, entryId);
			const branchBeforeEdit = typeof manager.getBranch === "function" ? manager.getBranch() : [];
			const editBaseIndex = baseEntryId ? branchBeforeEdit.findIndex((entry) => entry.id === baseEntryId) : -1;
			const discardedCompaction = branchBeforeEdit
				.slice(editBaseIndex + 1)
				.some((entry) => entry.type === "compaction");
			const commitReask = () => {
				const previousLeaf = manager.getLeafId();
				try {
					if (baseEntryId) manager.branch(baseEntryId);
					else manager.resetLeaf();
					manager.appendCustomEntry("pi-web-ui:reask", { version: 1 });
				} catch (err) {
					if (sessionFile) manager.setSessionFile(sessionFile);
					if (previousLeaf) manager.branch(previousLeaf);
					else manager.resetLeaf();
					clearFullHistoryCache(manager);
					throw err;
				}
			};
			if (deps.schedulerStore && sessionFile) {
				const discardedCalls = new Set<string>();
				const branch = manager.getBranch();
				const baseIndex = baseEntryId ? branch.findIndex((entry) => entry.id === baseEntryId) : -1;
				if (baseEntryId && baseIndex < 0) throw new Error("Reask base is no longer on the current branch");
				for (const entry of branch.slice(baseIndex + 1)) {
					if (entry.type !== "message" || entry.message.role !== "assistant") continue;
					for (const block of entry.message.content) {
						if (block.type === "toolCall" && block.name === "schedule") discardedCalls.add(block.id);
					}
				}
				// 取消定时任务必须先落盘成功再继续替跑；失败要连同转录一起回滚（issue #966 后落盘是异步的）。
				await deps.schedulerStore.cancelUnstartedFromCalls(sessionFile, discardedCalls, commitReask);
			} else {
				commitReask();
			}
			clearFullHistoryCache(manager);
			session.agent.state.messages = manager.buildSessionContext().messages;
			await session.reload();
			clearFullHistoryCache(manager);
			if (!current()) return;
			deps.applySessionOverrides(target);
			deps.invalidateSessionInfos();
			deps.scheduleSessionsRefresh();
			// 保留 msgIds / nextMsgId，避免编辑回退后前置保留消息的 ID 重排导致前端整屏重挂载或旧压缩卡误跳
			target.uiMessageCache.clear();
			target.userSeqByTs.clear();
			target.lastMessagesSig = "";
			target.lastMessagesArray = [];
			target.queueSteering = [];
			target.queueFollowUp = [];
			target.queuedSteeringEntries = [];
			target.queuedFollowUpEntries = [];
			if (prevModel && deps.hasSharedModelRuntime()) {
				try {
					const pm = prevModel as unknown as { provider: string; id: string };
					await deps.restoreKeyForModel(`${pm.provider}/${pm.id}`, target.cwd);
					if (!current()) return;
					await deps.applySessionModel(session, prevModel);
				} catch {}
			}
			if (!current()) return;
			if (prevThinking) {
				try {
					target.session.setThinkingLevel(prevThinking as Parameters<AgentSession["setThinkingLevel"]>[0]);
				} catch {}
			}
			// 释放快照抑制后再进入 prompt()，确保前端直接收到含新提问的衔接快照
			if (suppressed) {
				suppressed = false;
				deps.decSnapshotSuppressed();
			}
			await deps.prompt(trimmed, attachments, false, target, undefined, clientTurnId);
			if (!current()) return;
			deps.emit({
				type: "notice",
				level: "info",
				text: discardedCompaction
					? "已在当前对话重新提问，之后的压缩记录与后续历史已移除"
					: "已在当前对话重新提问，后续历史已移除",
				textEn: discardedCompaction
					? "Re-asked in the same conversation; later compactions and history removed"
					: "Re-asked in the same conversation; later history removed",
			});
		} finally {
			// 若在进入 prompt() 前提前 return 或抛错，兜底复位本次抑制计数
			if (suppressed) {
				suppressed = false;
				deps.decSnapshotSuppressed();
			}
		}
	} catch (err) {
		deps.emitPromptRejected(target, clientTurnId, text);
		deps.emit({
			type: "notice",
			level: "error",
			text: `编辑重问失败：${(err as Error).message}`,
			textEn: `Edit-and-reask failed: ${(err as Error).message}`,
		});
	}
	deps.flushSnapshot();
}
