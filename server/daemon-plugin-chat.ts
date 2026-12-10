/**
 * 插件无头会话驱动与快照读取（从 agent-service-daemon 抽出，零反向依赖）。
 *
 * 本模块只接收调用方注入的客户端登记簿与 attach 入口，不反向 import
 * agent-service-daemon / agent-service / index；会话对象以最小结构接口描述。
 * 行为、报错文案与边界条件与原 daemon 内实现保持完全一致。
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { checkPluginCwd } from "./client-id-utils.js";
import { QuiesceRejectedError, type Conversation } from "./contracts/agent-contracts.js";
import { normalizePluginChatAttachments } from "./plugin-chat-attachments.js";
import { pickLatestClientSnapshot } from "./plugin-conversation-view.js";
import type {
	PluginChatRequest,
	PluginChatResult,
	PluginConversationQuery,
	PluginConversationSnapshot,
} from "./plugins.js";
import type { PromptAttachment, ServerMessage } from "./protocol.js";

/** 插件无头会话所需的最小 ClientSession 结构（ClientSession 结构兼容）。 */
export interface PluginChatClient {
	readonly cwd: string;
	getConversation(id: string): Conversation | undefined;
	readConversationForPlugins(opts?: {
		preferActive?: boolean;
		includeSubagents?: boolean;
	}): PluginConversationSnapshot | null;
	switchModelOrThrow(modelId: string): Promise<void>;
	setThinking(level: string, conv?: Conversation): void;
	markPluginRun(runId: string, conv?: Conversation): string;
	setConversationIndependent(id: string, independent: boolean): void;
	setCwd(newCwd: string, options?: { forBotChat?: boolean; forNewChat?: boolean }): Promise<void>;
	findPluginRun(runId: string): Conversation | undefined;
	abortPluginRun(runId: string): Promise<{ ok: boolean; error?: string }>;
	llmEnvForPlugins(): { cwd: string; agentDir: string; fallbackModel?: { provider: string; id: string } };
	prompt(text: string, attachments?: PromptAttachment[], queue?: boolean, target?: Conversation): Promise<void>;
}

/** 插件对话驱动所需的宿主能力（状态与生命周期仍归 daemon 持有）。 */
export interface PluginChatHost {
	readonly clients: ReadonlyMap<string, PluginChatClient>;
	isQuiesced(): boolean;
	attach(clientId: string, send: (msg: ServerMessage) => void): Promise<PluginChatClient>;
}

/** 插件 LLM 单次补全的宿主能力。 */
export interface PluginLlmHost {
	readonly cwd: string;
	isQuiesced(): boolean;
	pluginClient(): PluginChatClient | undefined;
}

export function readConversationForPlugins(
	clients: ReadonlyMap<string, PluginChatClient>,
	opts?: PluginConversationQuery,
): PluginConversationSnapshot | null {
	const want = (opts?.clientId ?? "").trim();
	if (want) {
		const cs = clients.get(want);
		if (cs) {
			try {
				const s = cs.readConversationForPlugins({ preferActive: true, includeSubagents: true });
				if (s) return s;
			} catch {}
		}
	}
	const snaps: (PluginConversationSnapshot | null)[] = [];
	for (const cs of clients.values()) {
		try {
			snaps.push(cs.readConversationForPlugins());
		} catch {}
	}
	return pickLatestClientSnapshot(snaps);
}

export async function chatFromPlugin(
	host: PluginChatHost,
	pluginId: string,
	req: PluginChatRequest,
): Promise<PluginChatResult> {
	const safe = String(pluginId ?? "plugin").replace(/[^A-Za-z0-9_-]/g, "") || "plugin";
	const acct = String(req?.accountId ?? "default").replace(/[^A-Za-z0-9_-]/g, "") || "default";
	const clientId = `plugin:${safe}:${acct}`;
	const text = String(req?.text ?? "");
	const attachments = normalizePluginChatAttachments(req?.attachments);
	if (!text.trim()) throw new Error("chatFromPlugin: text 为空");
	if (host.isQuiesced()) throw new QuiesceRejectedError("插件无头调用被拒绝，请等服务器恢复后重试");
	const runId = `pr-${randomUUID()}`;
	const target = String(req?.conversationId ?? "").trim();
	if (target) {
		const own = host.clients.get(clientId);
		const ownConv = own?.getConversation(target);
		const hits: { owner: PluginChatClient; conv: Conversation; ownerId: string }[] = [];
		if (own && ownConv) hits.push({ owner: own, conv: ownConv, ownerId: clientId });
		else {
			for (const [ownerId, owner] of host.clients) {
				const conv = owner.getConversation(target);
				if (conv) hits.push({ owner, conv, ownerId });
			}
		}
		if (hits.length > 1) throw new Error("chatFromPlugin: ambiguous conversation id; rebind the channel");
		if (hits.length === 1) {
			const { owner, conv, ownerId } = hits[0];
			if (req.cwd && resolve(req.cwd) !== resolve(conv.cwd))
				throw new Error("chatFromPlugin: bound conversation cwd differs; start a new channel conversation");
			if (req.model || req.thinkingLevel) {
				if (owner.readConversationForPlugins()?.conversationId !== conv.id)
					throw new Error("chatFromPlugin: cannot change settings of an inactive bound conversation");
				if (req.model) await owner.switchModelOrThrow(req.model);
				if (req.thinkingLevel) owner.setThinking(req.thinkingLevel);
			}
			owner.markPluginRun(runId, conv);
			void owner
				.prompt(text, attachments, false, conv)
				.catch((err) => console.error("[plugin chat] prompt failed", err));
			return { conversationId: conv.id, clientId: ownerId, sessionId: conv.session.sessionId, runId };
		}
	}
	const cwdReq = String(req?.cwd ?? "").trim();
	let cwdAbs = "";
	if (cwdReq) {
		const chk = checkPluginCwd(cwdReq);
		if (!chk.ok) throw new Error(`chatFromPlugin: ${chk.error}`);
		cwdAbs = chk.abs ?? "";
	}
	const cs = await host.attach(clientId, () => {});
	cs.setConversationIndependent(cs.readConversationForPlugins()!.conversationId, req.independent ?? false);
	try {
		if (cwdAbs && cs.cwd !== cwdAbs) await cs.setCwd(cwdAbs);
	} catch (err) {
		throw new Error(`chatFromPlugin: 切换工作目录失败（${cwdAbs}）：${(err as Error).message}`);
	}
	const model = String(req?.model ?? "").trim();
	if (model) {
		try {
			await cs.switchModelOrThrow(model);
		} catch (err) {
			throw new Error(`chatFromPlugin: 切换模型失败（${model}）：${(err as Error).message}`);
		}
	}
	const thinking = String(req?.thinkingLevel ?? "").trim();
	if (thinking) {
		try {
			cs.setThinking(thinking);
		} catch (err) {
			throw new Error(`chatFromPlugin: 切换思考强度失败（${thinking}）：${(err as Error).message}`);
		}
	}
	let stampedId = "";
	try {
		stampedId = cs.markPluginRun(runId);
	} catch {}
	const conversationId = stampedId || (cs.readConversationForPlugins()?.conversationId ?? "");
	const conv = cs.getConversation(conversationId);
	void cs.prompt(text, attachments, false, conv).catch((err) => console.error("[plugin chat] prompt failed", err));
	return { conversationId, clientId, sessionId: conv?.session.sessionId, runId };
}

export async function abortPluginRun(
	clients: ReadonlyMap<string, PluginChatClient>,
	runId: string,
): Promise<{ ok: boolean; error?: string }> {
	for (const owner of clients.values()) {
		if (owner.findPluginRun(runId)) return owner.abortPluginRun(runId);
	}
	return { ok: false, error: "Plugin run is no longer active" };
}

export async function completeForPlugins(
	host: PluginLlmHost,
	pluginId: string,
	req: { prompt?: string; system?: string; model?: string; maxChars?: number; timeoutMs?: number },
): Promise<{
	ok: boolean;
	text?: string;
	model?: string;
	usage?: { input: number; output: number };
	error?: string;
}> {
	try {
		if (host.isQuiesced()) return { ok: false, error: "插件 LLM 调用被拒绝，请等服务器恢复后重试" };
		let env: { cwd: string; agentDir: string; fallbackModel?: { provider: string; id: string } };
		const agentDir = process.env.PI_CODING_AGENT_DIR ?? getAgentDir();
		try {
			const cs = host.pluginClient();
			env = cs?.llmEnvForPlugins() ?? { cwd: host.cwd, agentDir };
		} catch {
			env = { cwd: host.cwd, agentDir };
		}
		const mod = await import("./plugin-llm.js");
		const r = await mod.completeWithIsolatedSession(env, { ...req, prompt: String(req?.prompt ?? "") });
		if (!r.ok) return r;
		console.log(`[plugin:${pluginId}] llm.complete ok（模型 ${r.model}，输出 ${r.text.length} 字）`);
		return r;
	} catch (err) {
		return { ok: false, error: (err as Error).message };
	}
}
