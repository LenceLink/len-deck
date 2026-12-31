/**
 * Pi 引擎 Layer 2：历史查询、压缩明细、轮次 Diff 与插件对话只读视图模块。
 * 职责：承载 getCompactedMessages、getTurnDiff、searchSessions、scmGenCommitMessage、
 * readConversationForPlugins、listHistoryForPlugins、searchForPlugins。
 * 严禁反向导入 server/agent-service.ts。
 */
import { basename } from "node:path";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { ServerMessage, SessionSummary, UiMessage, UiTurnDiff } from "../protocol.js";
import type { ClientStateStore } from "../client-state.js";
import type { PluginConversationSnapshot } from "../plugins.js";
import type { ServerLang } from "../i18n.js";
import { pick } from "../i18n.js";
import { pickClientConversation } from "../plugin-conversation-view.js";
import { serializeStreamingMessage } from "../serialize.js";
import { getCompactedMessages, type SessionManagerLike } from "../compacted-history.js";
import { searchSessions as searchSessionTranscripts } from "../session-search.js";
import { emitSessionSearchResults, finalizeSessionSearchResults, sessionDisplayName } from "../domains/session-meta.js";
import { generateScmCommitMessage } from "../scm-commitmsg.js";

/** 历史查询与插件只读视图依赖接口 */
export interface PiHistoryOpsDeps {
	convs: Map<string, Conversation>;
	stateStore: ClientStateStore;
	getClientId: () => string;
	getCwd: () => string;
	getActiveId: () => string;
	getActiveConv: () => Conversation;
	getLang: () => ServerLang;
	getCommitPromptSettings: () => { mode: "replace" | "append"; prompt: string };
	getSearchController: () => AbortController | undefined;
	setSearchController: (controller: AbortController | undefined) => void;
	emit: (msg: ServerMessage) => void;
	messagesOf: (conv: Conversation) => UiMessage[];
	uiMessageKey: (conv: Conversation, m: any) => { n: number };
	getTurnDiffs: (conv: Conversation) => UiTurnDiff[];
	loadSessionInfos: (cwd?: string, opts?: { listOnly?: boolean }) => Promise<SessionInfo[]>;
}

export function runPiReadConversationForPlugins(
	deps: PiHistoryOpsDeps,
	opts?: { preferActive?: boolean; includeSubagents?: boolean },
): PluginConversationSnapshot | null {
	try {
		const target = pickClientConversation(deps.convs.values(), {
			active: opts?.preferActive ? deps.convs.get(deps.getActiveId()) : undefined,
			includeSubagents: opts?.includeSubagents,
		});
		if (!target) return null;
		const state = target.session.agent.state;
		let stats: PluginConversationSnapshot["stats"] = {
			totalMessages: 0,
			tokens: { input: 0, output: 0, total: 0 },
			cost: 0,
		};
		try {
			const s = target.session.getSessionStats();
			stats = { totalMessages: s.totalMessages, tokens: s.tokens, cost: s.cost };
		} catch {}
		let streamingMessage: UiMessage | null = null;
		try {
			streamingMessage = state.streamingMessage ? serializeStreamingMessage(state.streamingMessage) : null;
		} catch {}
		const curModel = target.session.model;
		const modelId = curModel ? `${curModel.provider}/${curModel.id}` : undefined;
		return {
			clientId: deps.getClientId(),
			conversationId: target.id,
			isSubagent: target.isSubagent,
			sessionId: target.session.sessionId,
			sessionFile: target.session.sessionFile,
			sessionDir: target.session.sessionManager?.getSessionDir?.(),
			title: target.title,
			model: modelId,
			at: target.lastActiveAt,
			isStreaming: target.session.isStreaming,
			messages: deps.messagesOf(target),
			streamingMessage,
			stats,
		};
	} catch (err) {
		console.error("[agent-service] readConversationForPlugins failed:", err);
		return null;
	}
}

export async function runPiListHistoryForPlugins(
	deps: PiHistoryOpsDeps,
	limit = 50,
): Promise<{ id: string; title: string; cwd: string; kind: "history"; isStreaming: false }[]> {
	try {
		const infos = await deps.loadSessionInfos(undefined, { listOnly: limit <= 200 });
		return infos.slice(0, Math.max(0, limit)).map((s) => ({
			id: s.path,
			title: (s.name?.trim() || s.firstMessage.trim() || basename(s.path)).slice(0, 60),
			cwd: deps.getCwd(),
			kind: "history" as const,
			isStreaming: false as const,
		}));
	} catch {
		return [];
	}
}

export async function runPiSearchForPlugins(
	deps: PiHistoryOpsDeps,
	query: string,
	limit = 20,
): Promise<{ id: string; title: string }[]> {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const out: { id: string; title: string }[] = [];
	for (const conv of deps.convs.values()) {
		if (conv.title.toLowerCase().includes(q)) out.push({ id: conv.id, title: conv.title });
		if (out.length >= limit) return out;
	}
	try {
		const infos = await deps.loadSessionInfos();
		const matched = (await searchSessionTranscripts(infos, q, { anchorCap: 0 })).map((r) => r.session);
		for (const s of matched) {
			out.push({
				id: s.path,
				title: (s.name?.trim() || s.firstMessage.trim() || basename(s.path)).slice(0, 60),
			});
			if (out.length >= limit) break;
		}
	} catch {}
	return out;
}

export function runPiGetCompactedMessages(
	deps: PiHistoryOpsDeps,
	compactionMessageId: string,
	targetConvId?: string,
	send?: (msg: ServerMessage) => void,
): void {
	const emit = send ?? deps.emit;
	const targetConv = targetConvId ? deps.convs.get(targetConvId) : deps.getActiveConv();
	if (!targetConv) throw new Error("Conversation no longer available");
	const sm = targetConv.session.sessionManager as SessionManagerLike;
	const result = getCompactedMessages(sm, compactionMessageId, (m) => deps.uiMessageKey(targetConv, m).n);
	emit({
		type: "compacted_messages_result",
		compactionMessageId,
		conversationId: targetConv.id,
		messages: result.messages,
		error: result.error,
	});
}

export function runPiGetTurnDiff(
	deps: PiHistoryOpsDeps,
	turnId: string,
	targetConvId?: string,
	send?: (msg: ServerMessage) => void,
): void {
	const emit = send ?? deps.emit;
	const targetConv = targetConvId ? deps.convs.get(targetConvId) : deps.getActiveConv();
	if (!targetConv) {
		emit({
			type: "turn_diff_result",
			turnId,
			conversationId: targetConvId ?? "",
			error: "Conversation no longer available",
		});
		return;
	}
	const found = deps.getTurnDiffs(targetConv).find((d) => d.turnId === turnId);
	emit({
		type: "turn_diff_result",
		turnId,
		conversationId: targetConv.id,
		...(found ? { turnDiff: found } : { error: "Turn diff not found" }),
	});
}

export async function runPiSearchSessions(deps: PiHistoryOpsDeps, query: string, reqId: number): Promise<void> {
	deps.getSearchController()?.abort();
	const controller = new AbortController();
	deps.setSearchController(controller);
	const cwd = deps.getCwd();
	const q = query.trim().toLowerCase();
	if (!q) {
		deps.setSearchController(undefined);
		emitSessionSearchResults(deps.emit, reqId, query, true, []);
		return;
	}
	try {
		const infos = await deps.loadSessionInfos(cwd);
		controller.signal.throwIfAborted();
		const matched = await searchSessionTranscripts(infos, q, { signal: controller.signal });
		if (controller.signal.aborted || deps.getCwd() !== cwd) return;
		const results = finalizeSessionSearchResults(
			matched
				.sort((a, b) => b.session.modified.getTime() - a.session.modified.getTime())
				.slice(0, 50)
				.map(({ session: s, anchors }) => {
					const isPinned = deps.stateStore?.isSessionPinned(cwd, s.path);
					const displayName = sessionDisplayName(s.name, s.firstMessage);
					const base: SessionSummary = {
						path: s.path,
						...(s.id ? { sessionId: s.id } : {}),
						name: s.name,
						displayName,
						firstMessage: s.firstMessage,
						messageCount: s.messageCount,
						modified: s.modified.getTime(),
						source: "web",
						...(isPinned ? { pinned: true } : {}),
					};
					return { ...base, anchors };
				}),
		);
		emitSessionSearchResults(deps.emit, reqId, query, true, results);
	} catch {
		if (!controller.signal.aborted && deps.getCwd() === cwd) {
			emitSessionSearchResults(deps.emit, reqId, query, false, []);
		}
	} finally {
		if (deps.getSearchController() === controller) deps.setSearchController(undefined);
	}
}

export async function runPiScmGenCommitMessage(
	deps: PiHistoryOpsDeps,
	reqId: number,
	conv?: Conversation,
	send?: (msg: ServerMessage) => void,
): Promise<void> {
	const targetConv = conv ?? deps.getActiveConv();
	const emit = send ?? deps.emit;
	const lang = deps.getLang();
	const cwd = targetConv.cwd;
	const reply = (ok: boolean, extra: { text?: string; error?: string }) => {
		emit({ type: "scm_data", reqId, kind: "commitmsg", ok, ...extra });
	};
	try {
		const runtime = targetConv.runtime.services.modelRuntime;
		const model = targetConv.session?.model;
		if (!model) {
			throw new Error(
				pick(
					lang,
					"当前没有可用模型——先在顶栏选择一个模型再生成",
					"No model available — pick one in the top bar first",
					"scm.commitmsg.no.model",
				),
			);
		}
		const commitSettings = deps.getCommitPromptSettings();
		const res = await generateScmCommitMessage({
			cwd,
			model,
			runtime,
			lang,
			promptMode: commitSettings.mode,
			customPrompt: commitSettings.prompt,
		});
		if (res.ok) {
			reply(true, { text: res.text });
		} else {
			reply(false, { error: res.error });
		}
	} catch (err) {
		reply(false, { error: err instanceof Error ? err.message : String(err) });
	}
}
