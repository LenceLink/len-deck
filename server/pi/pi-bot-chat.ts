/**
 * Pi 引擎 Layer 3（bot 域）：Bot 私聊、工具授权校验与配置重绑模块。
 * 职责：承载 botOf、executionMcpBridge、botToolAuthorization、botExecutionForConversation、
 * openBotChat、botFallbackModel、botModelUnavailableText、sameWorkspace、rebindBotChatIfStale。
 * 严禁反向导入 server/agent-service.ts。
 */
import { resolve } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { Conversation } from "../contracts/agent-contracts.js";
import { McpBridge, getMcpToolServer } from "../mcp-bridge.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import { checkGroupTaskPlanGuard } from "../device-center/group-plan-guard.js";
import {
	createBotChatCapability,
	latestBotChatTranscript,
	pickBotChatConversation,
	readBotChatBinding,
	resolveBotChatBot,
} from "../device-center/bot-chat.js";
import { getDefaultPiMcpProjects } from "./pi-mcp-host.js";
import { cachedPiSessionCoreDeps, extendPiSessionCore, type PiSessionCore } from "./pi-session-core.js";

/** Bot 私聊与权限域依赖接口 */
export interface PiBotChatDeps extends PiSessionCore {
	peekActive: () => Conversation | undefined;
	getBotExecution: () => BotExecutionCapability | undefined;
	getBotMcpBridge: () => McpBridge | undefined;
	attachBotBinding: (conv: Conversation, capability: BotExecutionCapability) => void;
	quiesceBlocked: () => boolean;
	setCwd: (newCwd: string, opts?: { forBotChat?: boolean; forNewChat?: boolean }) => Promise<void>;
	switchConversation: (id: string) => Promise<void>;
	switchSession: (path: string) => Promise<void>;
	newChat: (
		preset?: string,
		ephemeral?: boolean,
		onReady?: (id: string) => void,
		independent?: boolean,
		botId?: string,
	) => Promise<boolean>;
	applyToolGating: (session: AgentSession, preset?: string) => void;
	setModel: (modelId: string, conv?: Conversation) => Promise<void>;
}

/** 两个工作目录是不是同一个（win32 下大小写无意义）。 */
export function isSameWorkspace(a?: string, b?: string): boolean {
	if (!a || !b) return false;
	try {
		const left = resolve(a);
		const right = resolve(b);
		return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
	} catch {
		return false;
	}
}

export function resolvePiBotOf(deps: PiBotChatDeps, conversationId?: string): BotExecutionCapability | undefined {
	const id = conversationId ?? deps.getActiveId();
	if (!id) return deps.getBotExecution();
	const conv = deps.convs.get(id);
	if (conv?.bot) return conv.bot;
	const pending = deps.pendingBotChat.get(id);
	if (pending) {
		if (conv) deps.attachBotBinding(conv, pending);
		return pending;
	}
	return deps.getBotExecution();
}

export function resolvePiExecutionMcpBridge(
	deps: PiBotChatDeps,
	cwd: string,
	conversationId?: string,
): McpBridge | undefined {
	// 私聊是会话级 Bot 能力：MCP 只看这个 Bot 允许的 server，绝不回落到项目的 MCP。
	if (conversationId && (deps.convs.get(conversationId)?.bot || deps.pendingBotChat.has(conversationId))) {
		return deps.botMcpByConversation.get(conversationId);
	}
	return deps.getBotExecution() ? deps.getBotMcpBridge() : getDefaultPiMcpProjects()?.getBridge(cwd);
}

export function checkPiBotToolAuthorization(
	deps: PiBotChatDeps,
	name: string,
	cwd: string,
	params?: unknown,
	phase: "execute" | "register" = "execute",
	conversationId?: string,
): { allowed: boolean; reason?: string } {
	// 身份必须按执行这次调用的会话解析，防止后台 Bot 套用前台会话白名单
	const bot = resolvePiBotOf(deps, conversationId);
	if (!bot) return { allowed: true };
	bot.assertActive();
	if (bot.planOnly && phase === "execute") {
		const denial = checkGroupTaskPlanGuard(name, params ?? {}, true);
		if (denial) return { allowed: false, reason: denial.reason };
	}
	const mcp = resolvePiExecutionMcpBridge(deps, cwd, conversationId)?.getTools() ?? [];
	const matches = mcp.filter((tool) => tool.name === name);
	if (!(phase === "register" ? bot.allowsToolRegistration(name) : bot.allowsTool(name, params ?? {}))) {
		return { allowed: false, reason: "Tool is not authorized for this Bot" };
	}
	if (matches.length && !(matches.length === 1 && bot.bot.mcpServers.includes(getMcpToolServer(matches[0]) ?? ""))) {
		return { allowed: false, reason: "Bot MCP tool authorization mismatch" };
	}
	return { allowed: true };
}

/**
 * 解析一个会话该用哪个 Bot 能力（私聊）：
 * 1. 已绑定 → 直接用；2. 转录里带 `webui/bot-chat` → 按当前 Bot 配置重建；3. 普通对话返回 undefined。
 */
export async function resolvePiBotExecutionForConversation(
	deps: PiBotChatDeps,
	ownerId: string | undefined,
	sessionManager: { getEntries?: () => Array<{ type?: string; customType?: string; data?: unknown }> },
	_cwd: string,
): Promise<BotExecutionCapability | undefined> {
	const bound = resolvePiBotOf(deps, ownerId);
	if (bound) return bound;
	let entries: Array<{ type?: string; customType?: string; data?: unknown }> = [];
	try {
		entries = sessionManager.getEntries?.() ?? [];
	} catch {
		entries = [];
	}
	const binding = readBotChatBinding(entries);
	if (!binding) return undefined;
	const created = await createBotChatCapability(binding.botId);
	if (!created) return undefined;
	if (!ownerId) return created.capability;
	deps.pendingBotChat.set(ownerId, created.capability);
	const conv = deps.convs.get(ownerId);
	if (conv) deps.attachBotBinding(conv, created.capability);
	return created.capability;
}

/** Bot 没配模型时的兜底：本机默认模型 → 项目模型 → 当前活动会话正在用的模型。 */
export function resolvePiBotFallbackModel(deps: PiBotChatDeps, cwd?: string): string | undefined {
	const configured = deps.stateStore?.getDefaultModel("pi");
	if (configured) return configured;
	const workspace = cwd || deps.getCwd();
	if (workspace) {
		try {
			const forProject = deps.stateStore?.getProjectModel(deps.getClientId(), workspace, "pi");
			if (forProject) return forProject;
		} catch {}
	}
	try {
		const model = deps.peekActive()?.session?.agent?.state?.model as { provider?: string; id?: string } | undefined;
		if (model?.provider && model.id) return `${model.provider}/${model.id}`;
	} catch {}
	return undefined;
}

export function formatPiBotModelUnavailableText(error: unknown): string {
	const reason = (error as Error)?.message ?? String(error);
	return `这个智能体还没有可用模型（${reason}）：请先在设置里选择一个模型，或到设备中心给它配置模型 / This agent has no usable model yet (${reason}): pick one in Settings or set it for the agent in the device center`;
}

/** 已开的私聊遇到 Bot 改过配置（revision 变化）时按当前配置重绑。 */
export async function runPiRebindBotChatIfStale(deps: PiBotChatDeps, conv: Conversation, botId: string): Promise<void> {
	const current = conv.bot;
	if (!current) return;
	const bot = await resolveBotChatBot(botId);
	if (!bot || bot.revision === current.bot.revision) return;
	let busy = false;
	try {
		busy = conv.session.isIdle === false;
	} catch {}
	if (busy) {
		deps.emit({
			type: "notice",
			level: "info",
			text: "这个智能体的配置已更新：本轮结束后再点开它，就会按新配置生效。",
			textEn: "This agent was updated; open it again after the current turn to apply the new configuration.",
		});
		return;
	}
	const created = await createBotChatCapability(botId);
	if (!created) return;
	try {
		created.capability.captureModel(resolvePiBotFallbackModel(deps, bot.cwd));
	} catch (error) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: `智能体已更新，但新配置没有可用模型：${(error as Error).message}。先选一个模型后再点开它。`,
			textEn: `The agent was updated, but its new configuration has no usable model: ${(error as Error).message}. Pick a model, then open it again.`,
		});
		return;
	}
	current.revoke();
	deps.attachBotBinding(conv, created.capability);
	const staleBridge = deps.botMcpByConversation.get(conv.id);
	if (staleBridge) {
		deps.botMcpByConversation.delete(conv.id);
		try {
			staleBridge.dispose();
		} catch {}
	}
	if (created.bot.mcpServers.length > 0) {
		try {
			const bridge = new McpBridge(deps.stateStore.dataDir, undefined, {
				agentDir: deps.agentDir,
				cwd: conv.cwd,
				allowedServers: created.bot.mcpServers,
			});
			await bridge.load();
			deps.botMcpByConversation.set(conv.id, bridge);
		} catch {}
	}
	deps.applyToolGating(conv.session, conv.agentPreset);
	const target = bot.model;
	if (target) {
		try {
			await deps.setModel(`${target.provider}/${target.modelId}`, conv);
		} catch {}
	}
	deps.emit({
		type: "notice",
		level: "info",
		text: "这个智能体已更新：身份、工具与记忆按新配置生效。",
		textEn: "Agent updated: identity, tools and memory now follow the new configuration.",
	});
}

export async function runPiOpenBotChat(
	deps: PiBotChatDeps,
	botId: string,
	opts?: { fresh?: boolean },
): Promise<boolean> {
	if (deps.quiesceBlocked()) return false;
	const bot = await resolveBotChatBot(botId);
	if (!bot) {
		deps.emit({
			type: "notice",
			level: "error",
			text: "这个智能体已不可用（被删除或停用），请到设备中心确认后再试。",
			textEn: "This agent is unavailable (deleted or disabled). Check the device center and retry.",
		});
		return false;
	}
	if (!isSameWorkspace(deps.getCwd(), bot.cwd)) {
		await deps.setCwd(bot.cwd, { forBotChat: true });
		if (!isSameWorkspace(deps.getCwd(), bot.cwd)) {
			deps.emit({
				type: "notice",
				level: "error",
				text: `无法切换到智能体的工作目录：${bot.cwd}。请确认目录存在，或到设备中心修改 Bot 的工作目录。`,
				textEn: `Could not switch to the agent workspace: ${bot.cwd}. Check that it exists, or edit the Bot workspace in the device center.`,
			});
			return false;
		}
	}
	if (opts?.fresh !== true) {
		const open = pickBotChatConversation(
			[...deps.convs.values()].filter((conv) => isSameWorkspace(conv.cwd, bot.cwd)),
			bot.id,
			deps.getActiveId(),
		);
		if (open) {
			if (open.id === deps.getActiveId()) {
				deps.pushSettings();
				deps.flushSnapshot();
			} else {
				await deps.switchConversation(open.id);
			}
			await runPiRebindBotChatIfStale(deps, open, bot.id);
			return true;
		}
		const latest = latestBotChatTranscript(deps.agentDir, bot.id, bot.cwd);
		if (latest) {
			await deps.switchSession(latest);
			return true;
		}
	}
	try {
		return await deps.newChat(undefined, false, undefined, true, bot.id);
	} catch (error) {
		deps.emit({
			type: "notice",
			level: "error",
			text: `无法打开私聊：${(error as Error).message}`,
			textEn: `Could not open the private chat: ${(error as Error).message}`,
		});
		return false;
	}
}

const botChatCache = new WeakMap<object, PiBotChatDeps>();

/** 构造 Bot 私聊与权限域协作者依赖（宿主属性由 PiSessionCore getter 实时透传） */
export function createPiBotChatDeps(core: PiSessionCore, host: any): PiBotChatDeps {
	return cachedPiSessionCoreDeps(botChatCache, host, () => {
		const specific: Partial<PiBotChatDeps> = {
			peekActive: () => host.peekActive(),
			getBotExecution: () => host.botExecution,
			getBotMcpBridge: () => host.botMcpBridge,
			attachBotBinding: (conv, capability) => host.attachBotBinding(conv, capability),
			quiesceBlocked: () => host.quiesceBlocked(),
			setCwd: (newCwd, opts) => host.setCwd(newCwd, opts),
			switchConversation: (id) => host.switchConversation(id),
			switchSession: (path) => host.switchSession(path),
			newChat: (preset, ephemeral, onReady, independent, botId) =>
				host.newChat(preset, ephemeral, onReady, independent, botId),
			applyToolGating: (session, preset) => host.applyToolGating(session, preset),
			setModel: (modelId, conv) => host.setModel(modelId, conv),
		};
		return extendPiSessionCore<PiBotChatDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}
