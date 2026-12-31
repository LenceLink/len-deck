/**
 * Pi 会话持久化固化与单消息删除操作（Layer 2）。
 *
 * 承载 `persistConversation` 与 `deleteMessage`，保持 `pi-session-dismiss.ts` 与
 * `pi-session-lifecycle.ts` 各自严守 600 有效行上限。
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { writeAtomic } from "../atomic-file.js";
import type { ClientStateStore } from "../client-state.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { clearFullHistoryCache } from "../full-history.js";
import { messageDeletionTargets } from "../message-deletion.js";
import type { ServerMessage } from "../protocol.js";
import { resolveWorkspaceSessionDir } from "../remote-ssh-service.js";

/** 会话固化依赖接口 */
export interface PiPersistConversationDeps {
	agentDir: string;
	convs: Map<string, Conversation>;
	stateStore: ClientStateStore;
	getCwd: () => string;
	emit: (msg: ServerMessage) => void;
	emitConversations: () => void;
	pushProjects: () => Promise<void>;
	flushSnapshot: (forceFull?: boolean) => void;
}

/** 单消息删除依赖接口 */
export interface PiDeleteMessageDeps {
	convs: Map<string, Conversation>;
	getActiveConv: () => Conversation;
	quiesceBlocked: () => boolean;
	emit: (msg: ServerMessage) => void;
	flushSnapshot: (forceFull?: boolean) => void;
	resolveMessageEntry: (conv: Conversation, messageId: string) => SessionEntry | null;
	visibleBranchEntries: (conv: Conversation) => SessionEntry[];
	invalidateSessionInfos: (filePath?: string) => void;
	scheduleSessionsRefresh: () => void;
}

/** 将临时会话或子代理固化为持久化普通对话 */
export async function runPiPersistConversation(deps: PiPersistConversationDeps, id: string): Promise<void> {
	const conv = deps.convs.get(id);
	if (!conv) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: "该对话不存在或已关闭",
			textEn: "This conversation does not exist or is already closed",
		});
		return;
	}
	const sm = (conv.session as unknown as { sessionManager?: SessionManager }).sessionManager;
	if (!conv.isSubagent && !conv.isEphemeral && sm?.isPersisted?.()) {
		deps.emit({
			type: "notice",
			level: "info",
			text: `对话「${conv.title}」已是持久化对话，无需固化`,
			textEn: `Conversation "${conv.title}" is already persistent`,
		});
		return;
	}
	const wasEphemeral = !!conv.isEphemeral;
	try {
		const cwd = conv.cwd || deps.getCwd();
		const sessionBaseDir = resolveWorkspaceSessionDir(deps.stateStore?.dataDir, cwd);
		const sampleSm = SessionManager.create(sessionBaseDir);
		const sessionDir = sampleSm.getSessionDir();
		if (!existsSync(sessionDir)) {
			mkdirSync(sessionDir, { recursive: true });
		}
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const sessionId = sm?.getSessionId?.() || randomUUID();
		const sessionFile = join(sessionDir, `${fileTimestamp}_${sessionId}.jsonl`);

		const entries = (sm as unknown as { fileEntries?: unknown[] })?.fileEntries ?? [];
		let entriesToWrite = entries;
		if (!entriesToWrite.some((e: unknown) => (e as { type?: string })?.type === "session")) {
			const header = {
				type: "session",
				version: 3,
				id: sessionId,
				timestamp,
				cwd,
			};
			entriesToWrite = [header, ...entriesToWrite];
		}
		await writeAtomic(sessionFile, entriesToWrite.map((e) => JSON.stringify(e)).join("\n") + "\n");

		if (sm) {
			sm.setSessionFile(sessionFile);
			clearFullHistoryCache(sm);
			(sm as unknown as { sessionDir: string }).sessionDir = sessionDir;
			(sm as unknown as { persist: boolean }).persist = true;
			(sm as unknown as { flushed: boolean }).flushed = true;
		}
		conv.isSubagent = false;
		conv.isEphemeral = false;
		if (wasEphemeral) {
			const ephemeralDir = join(deps.agentDir, "ephemeral-sessions", conv.id);
			try {
				rmSync(ephemeralDir, { recursive: true, force: true });
			} catch {}
		}

		deps.emitConversations();
		await deps.pushProjects();
		deps.flushSnapshot();

		deps.emit({
			type: "notice",
			level: "info",
			text: wasEphemeral
				? `已将临时对话「${conv.title}」保存为正式对话，并存入历史记录`
				: `已将子代理「${conv.title}」固化为普通对话，并保存至历史记录`,
			textEn: wasEphemeral
				? `Saved ephemeral conversation "${conv.title}" as a regular conversation in history`
				: `Solidified subagent "${conv.title}" into a regular conversation saved to history`,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		deps.emit({
			type: "notice",
			level: "error",
			text: `固化失败：${msg}`,
			textEn: `Failed to persist conversation: ${msg}`,
		});
	}
}

/** 删除会话中的单条/一组关联消息 */
export async function runPiDeleteMessage(
	deps: PiDeleteMessageDeps,
	messageId: string,
	conversationId?: string,
): Promise<void> {
	if (deps.quiesceBlocked()) return;
	const target = conversationId ? deps.convs.get(conversationId) : deps.getActiveConv();
	try {
		if (!target) throw new Error("Conversation is no longer available");
		const session = target.session;
		if (session.isStreaming) throw new Error("Stop generation before deleting a message");
		const manager = session.sessionManager;
		if (typeof manager.appendContextEdit !== "function")
			throw new Error("This engine does not support message deletion");
		const entry = deps.resolveMessageEntry(target, messageId);
		if (!entry) throw new Error("Message not found");
		const visibleEntries = deps.visibleBranchEntries(target);
		const entryIndex = visibleEntries.findIndex((item) => item.id === entry.id);
		const beforeCompaction =
			entryIndex >= 0 && visibleEntries.slice(entryIndex + 1).some((item) => item.type === "compaction");
		const ids = messageDeletionTargets(visibleEntries, entry.id);
		try {
			for (const id of ids) manager.appendContextEdit(id, null);
		} catch (error) {
			if (session.sessionFile) manager.setSessionFile(session.sessionFile);
			throw error;
		} finally {
			clearFullHistoryCache(manager);
			session.agent.state.messages = manager.buildSessionContext().messages;
			target.uiMessageCache.clear();
			target.userSeqByTs.clear();
			target.lastMessagesSig = "";
			target.lastMessagesArray = [];
		}
		deps.invalidateSessionInfos();
		deps.scheduleSessionsRefresh();
		if (beforeCompaction) {
			deps.emit({
				type: "notice",
				level: "info",
				text: "该消息位于历史压缩之前，已从当前视图隐藏；此前生成的压缩摘要仍可能保留相关内容。",
				textEn:
					"This message is before a compaction and has been hidden from view; the compaction summary may still retain its content.",
			});
		}
	} catch (error) {
		deps.emit({
			type: "notice",
			level: "error",
			text: `删除消息失败：${(error as Error).message}`,
			textEn: `Failed to delete message: ${(error as Error).message}`,
		});
	}
	deps.flushSnapshot();
}
