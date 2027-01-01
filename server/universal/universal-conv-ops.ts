/**
 * Universal 会话基础操作协作者（从 universal-session.ts 拆出）。
 *
 * 负责重命名、删除、关闭、置顶与草稿保存；会话集合/草稿缓存/激活会话仍归属 UniversalSession，
 * 切活跃会话必须经 host.setActiveConvId(id) 统一收口，禁止直接写 activeConvId。
 */
import { existsSync } from "node:fs";
import { normalizePathKey, type ClientStateStore } from "../client-state.js";
import {
	emitSessionSearchResults,
	finalizeSessionSearchResults,
	type SessionDraftCache,
} from "../domains/session-meta.js";
import { buildRemovedProjectKeys } from "../domains/project-registry.js";
import type { ServerMessage, SessionSearchResult, UiTextBlock } from "../protocol.js";
import { createLogger } from "../logger.js";
import type { UniversalConversationStateStore } from "./universal-conv-state.js";
import type { DriverSessionHooks } from "./driver-session-hooks.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";

const convOpsLog = createLogger("universal-conv-ops");

/** 会话基础操作所需的最小宿主视图（可变字段均为实时 getter，避免构造期快照） */
export interface UniversalConvOpsHost {
	readonly conversations: Map<string, UniversalConversation>;
	readonly activeConv: UniversalConversation;
	readonly activeConvId: string;
	readonly cwd: string;
	readonly clientId: string;
	readonly store: UniversalSessionStore;
	readonly stateStore?: ClientStateStore;
	readonly convStateStore: UniversalConversationStateStore;
	readonly planModePrevByConv: Map<string, string>;
	readonly deliveryGate: { closeConversation(conv: UniversalConversation): void };
	readonly sessionDrafts: SessionDraftCache;
	readonly markerOrigins: Map<string, { conv: UniversalConversation; cwd: string }>;
	readonly driverHooks: DriverSessionHooks;
	/** 统一收口激活会话切换（只委托私有 setActiveConvId，保持唯一赋值点） */
	setActiveConvId(id: string): void;
	stopAgyWatcher(convId: string): void;
	stopSubagent(convId: string): Promise<void>;
	newChat(preset?: string, ephemeral?: boolean, onReady?: (id: string) => void): Promise<boolean | void>;
	flushSnapshot(forceFull?: boolean): void;
	refreshSessions(opts?: { force?: boolean }): Promise<void>;
	sendSessionListForCwd(targetCwd: string): Promise<void>;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	send(msg: ServerMessage): void;
	resolveSessionDisplayName(conv: UniversalConversation, firstMsg: string): string;
	/** 释放该会话在回滚同步屏蔽表中的登记（由宿主收口，协作者不直接触碰引擎专属字段） */
	releaseRollbackSyncSuppression(convId: string): void;
}

/** 查找指定会话 ID 所属的工作目录（优先前端提示目录与当前 cwd，其次遍历最近项目及镜像全局索引） */
export async function resolveConversationCwd(
	host: UniversalConvOpsHost,
	id: string,
	cwdHint?: string,
): Promise<string | null> {
	const trimmedHint = cwdHint?.trim();
	if (trimmedHint && (await host.store.loadConversationAsync(trimmedHint, id))) {
		return trimmedHint;
	}
	if (await host.store.loadConversationAsync(host.cwd, id)) return host.cwd;
	if (typeof host.stateStore?.getRecentProjects === "function") {
		const projects = await host.stateStore.getRecentProjects(host.clientId);
		for (const p of projects) {
			if (p?.path && (await host.store.loadConversationAsync(p.path, id))) {
				return p.path;
			}
		}
	}
	// 原生镜像会话可能尚未在本地 universal-sessions 落盘，从全局索引反查所属工作区
	if (host.driverHooks.isMirrorConversationId(id)) {
		const ws = host.driverHooks.findMirrorWorkspacePath(id, host.store);
		if (ws) return ws;
	}
	// 若调用方明确传入了有效目录（例如跨项目列表项自带的 cwd，或尚未落盘的原生会话），直接以该目录为准
	if (trimmedHint && existsSync(trimmedHint)) {
		return trimmedHint;
	}
	return null;
}

/** 重命名会话并落盘、同步会话标题索引（冷会话未常驻内存时直接改盘） */
export async function renameConversation(host: UniversalConvOpsHost, id: string, name: string): Promise<void> {
	const trimmed = (name ?? "").trim();
	if (!trimmed) return;
	const conv = host.conversations.get(id);
	if (conv) {
		conv.title = trimmed;
		conv.titleManual = true;
		conv.updatedAt = Date.now();
		if (!conv.isEphemeral) {
			await host.store.saveConversation(host.cwd, conv);
		}
		if (host.stateStore) {
			host.stateStore.saveSessionTitle(host.cwd, id, trimmed);
		}
		host.flushSnapshot();
		void host.refreshSessions();
		return;
	}
	const saveCwd = (await resolveConversationCwd(host, id)) ?? host.cwd;
	await host.store.renameConversation(saveCwd, id, trimmed);
	if (host.stateStore) {
		host.stateStore.saveSessionTitle(saveCwd, id, trimmed);
	}
	host.flushSnapshot();
	void host.refreshSessions();
}

/** 重命名会话（支持内存未命中时按 id 反查所属项目并直接重命名磁盘会话） */
export async function renameSession(host: UniversalConvOpsHost, path: string, name: string): Promise<void> {
	const trimmed = (name ?? "").trim();
	if (!trimmed) return;
	const id = path.trim() || host.activeConvId;
	const conv = host.conversations.get(id) ?? (host.activeConvId === id ? host.activeConv : null);
	if (conv) {
		conv.title = trimmed;
		conv.titleManual = true;
		conv.updatedAt = Date.now();
		if (!conv.isEphemeral) {
			await host.store.saveConversation(host.cwd, conv);
		}
		if (host.stateStore) {
			host.stateStore.saveSessionTitle(host.cwd, id, trimmed);
		}
		host.flushSnapshot();
		void host.refreshSessions();
		return;
	}
	const saveCwd = (await resolveConversationCwd(host, id)) ?? host.cwd;
	await host.store.renameConversation(saveCwd, id, trimmed);
	if (host.stateStore) {
		host.stateStore.saveSessionTitle(saveCwd, id, trimmed);
	}
	host.flushSnapshot();
	void host.refreshSessions();
}

/** 删除会话：先删磁盘与共享内存态，内存中存在时走 dismissConversation 收尾 */
export async function deleteSession(host: UniversalConvOpsHost, path: string, cwdHint?: string): Promise<void> {
	const targetId = path.trim() || host.activeConvId;
	const targetCwd = await resolveConversationCwd(host, targetId, cwdHint);
	if (!targetCwd) {
		host.emitNotice(
			"warning",
			"未找到该对话所属的项目目录，无法删除",
			"Could not locate the project directory for this conversation; delete aborted",
		);
		return;
	}
	await host.store.deleteConversation(targetCwd, targetId);
	// 显式删除会话时清理共享单源内存态（计划/标记）与本端模式记忆，单个 session.dispose() 不清理共享态
	host.convStateStore.deleteConversation(targetId);
	host.planModePrevByConv.delete(targetId);
	host.stateStore?.deleteSessionTitle(targetCwd, targetId);
	if (host.conversations.has(targetId)) {
		await dismissConversation(host, targetId, true, true);
	} else {
		void host.refreshSessions();
		if (normalizePathKey(targetCwd) !== normalizePathKey(host.cwd)) {
			await host.sendSessionListForCwd(targetCwd);
		}
		host.flushSnapshot();
	}
}

/** 关闭/移除内存会话（含子代理级联关闭与激活会话兜底切换） */
export async function dismissConversation(
	host: UniversalConvOpsHost,
	id: string,
	withFinishedSubagents = false,
	force = false,
): Promise<void> {
	const conv = host.conversations.get(id);
	if (!conv) return;
	host.deliveryGate.closeConversation(conv);

	if (withFinishedSubagents) {
		const kids = Array.from(host.conversations.values()).filter(
			(c) => c.isSubagent && c.subagentParentId === id && !c.subagentStreaming,
		);
		for (const kid of kids) {
			await dismissConversation(host, kid.id, false, force);
		}
	}

	if (conv.isSubagent && conv.subagentStreaming) {
		await host.stopSubagent(id);
	}

	host.stopAgyWatcher(id);
	host.releaseRollbackSyncSuppression(id);
	host.conversations.delete(id);
	host.sessionDrafts.delete(id);
	host.markerOrigins.delete(id);

	if (host.activeConvId === id) {
		const nonSubagents = Array.from(host.conversations.values()).filter((c) => !c.isSubagent);
		if (nonSubagents.length > 0) {
			host.setActiveConvId(nonSubagents[0].id);
		} else {
			const anyRemaining = Array.from(host.conversations.values());
			if (anyRemaining.length > 0) {
				host.setActiveConvId(anyRemaining[0].id);
			} else {
				await host.newChat();
				return;
			}
		}
	}
	host.flushSnapshot();
	void host.refreshSessions();
}

/** 清理指定父会话下所有已结束的子代理会话 */
export async function dismissFinishedSubagents(host: UniversalConvOpsHost, parentId?: string): Promise<void> {
	const targets = Array.from(host.conversations.values()).filter(
		(c) => c.isSubagent && !c.subagentStreaming && (!parentId || c.subagentParentId === parentId),
	);
	for (const t of targets) {
		await dismissConversation(host, t.id, false, true);
	}
}

/** 置顶/取消置顶会话（按 id 或路径定位） */
export async function pinSession(host: UniversalConvOpsHost, path: string, pinned: boolean): Promise<void> {
	const targetId = path.trim() || host.activeConvId;
	await setConversationPinned(host, targetId, pinned);
}

/** 设置指定会话置顶状态并同步磁盘与状态索引（冷会话未常驻内存时直接改盘） */
export async function setConversationPinned(host: UniversalConvOpsHost, id: string, pinned: boolean): Promise<void> {
	const conv = host.conversations.get(id);
	if (conv) {
		conv.pinned = pinned;
		if (!conv.isEphemeral) {
			await host.store.pinConversation(host.cwd, id, pinned);
		}
		if (host.stateStore) {
			host.stateStore.setSessionPinned(host.cwd, id, pinned);
		}
		host.flushSnapshot();
		void host.refreshSessions();
		return;
	}
	const targetCwd = (await resolveConversationCwd(host, id)) ?? host.cwd;
	await host.store.pinConversation(targetCwd, id, pinned);
	if (host.stateStore) {
		host.stateStore.setSessionPinned(targetCwd, id, pinned);
	}
	host.flushSnapshot();
	void host.refreshSessions();
}

/** 保存会话输入草稿到内存缓存 */
export function saveDraft(host: UniversalConvOpsHost, sessionId: string, text: string, ts: number): void {
	host.sessionDrafts.save(sessionId, text, ts);
}

/** 推送最近项目列表（过滤已被移除的项目） */
export async function pushProjects(host: UniversalConvOpsHost): Promise<void> {
	if (typeof host.stateStore?.getRecentProjects !== "function") return;
	const projects = await host.stateStore.getRecentProjects(host.clientId);
	const removedKeys =
		typeof host.stateStore.getRemovedProjects === "function"
			? buildRemovedProjectKeys(host.stateStore.getRemovedProjects(host.clientId))
			: undefined;
	const filtered = removedKeys ? projects.filter((p) => !removedKeys.has(normalizePathKey(p.path))) : projects;
	host.send({ type: "projects", projects: filtered });
}

/** 在当前工作目录的会话标题与消息正文中检索关键字并回推结果 */
export async function searchSessions(host: UniversalConvOpsHost, query: string, reqId: number): Promise<void> {
	const q = query.trim().toLowerCase();
	if (!q) {
		emitSessionSearchResults((m) => host.send(m), reqId, query, true, []);
		return;
	}
	try {
		const diskConvs = await host.store.listConversationsAsync(host.cwd);
		// 跨 await 后取内存态快照，避免把等待期间已删除的会话再合并回搜索结果
		const memoryConvs = Array.from(host.conversations.values());
		const convMap = new Map<string, UniversalConversation>();
		for (const c of diskConvs) {
			convMap.set(c.id, c);
		}
		for (const c of memoryConvs) {
			convMap.set(c.id, c);
		}

		const results: SessionSearchResult[] = [];
		for (const conv of convMap.values()) {
			const titleMatches = conv.title.toLowerCase().includes(q);
			const anchors: { role: string; timestamp: number }[] = [];
			let anyMessageMatches = false;

			for (const m of conv.messages) {
				let msgText = "";
				for (const b of m.content) {
					if (b.type === "text" && typeof (b as UiTextBlock).text === "string") {
						msgText += (b as UiTextBlock).text + "\n";
					}
				}
				if (msgText.toLowerCase().includes(q)) {
					anyMessageMatches = true;
					anchors.push({
						role: m.role,
						timestamp: m.timestamp ?? conv.updatedAt,
					});
				}
			}

			if (titleMatches || anyMessageMatches) {
				const firstUser = conv.messages.find((m) => m.role === "user");
				const firstText = firstUser?.content.find((b) => b.type === "text");
				const firstMsg =
					firstText && "text" in firstText && typeof (firstText as UiTextBlock).text === "string"
						? (firstText as UiTextBlock).text
						: conv.title;

				results.push({
					path: conv.id,
					sessionId: conv.id,
					name: conv.title,
					displayName: host.resolveSessionDisplayName(conv, firstMsg),
					firstMessage: firstMsg,
					messageCount: conv.messages.length,
					modified: conv.updatedAt,
					source: "web",
					anchors: anchors.slice(0, 10),
				});
			}
		}

		const payload: ServerMessage = {
			type: "session_search_results",
			reqId,
			query,
			ok: true,
			results: finalizeSessionSearchResults(results),
		};
		(payload as Record<string, unknown>).hits = payload.results;
		host.send(payload);
	} catch (err) {
		convOpsLog.warn("session_search_failed", { reqId, err: err instanceof Error ? err.message : String(err) });
		emitSessionSearchResults((m) => host.send(m), reqId, query, false, []);
	}
}
