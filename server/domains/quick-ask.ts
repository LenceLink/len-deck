import { normalizePathKey } from "../client-state.js";
import { modelSessionId } from "../model-session.js";
import { createQuickAskRuntime } from "../quick-ask.js";
import {
	captureQuickAskConversation,
	type QuickAskConversationSnapshot,
	type QuickAskConversationSource,
} from "../quick-ask-context.js";
import { normalizeQuickAskSettings } from "../quick-ask-settings.js";

export interface QuickAskMemoryConversation {
	title: string;
	sessionFile?: string;
	messages: readonly { role: string; content?: unknown }[];
	cwd?: string;
}

export interface QuickAskDiskConversation {
	title: string;
	sessionPath?: string;
	messages: readonly { role: string; content?: unknown }[];
	cwd?: string;
}

export interface QuickAskConversationLookup {
	/** 从当前活跃内存中查找（若按 sessionFile 匹配且未命中则返回 undefined） */
	findInMemory: (source: QuickAskConversationSource) => QuickAskMemoryConversation | undefined;
	/** 内存未命中时从磁盘历史加载 */
	readFromDisk?: (source: QuickAskConversationSource) => Promise<QuickAskDiskConversation | undefined>;
}

/**
 * 统一三引擎（pi / universal / dsh）的随手问会话引用读取逻辑：
 * 1. 先检查信号中止；
 * 2. 优先内存查找并校验 sessionFile 路径一致性；
 * 3. 回退磁盘历史会话并生成统一 QuickAskConversationSnapshot。
 */
export async function resolveQuickAskConversation(
	source: QuickAskConversationSource,
	signal: AbortSignal,
	lookup: QuickAskConversationLookup,
): Promise<QuickAskConversationSnapshot | undefined> {
	signal.throwIfAborted();
	const mem = lookup.findInMemory(source);
	if (mem) {
		if (
			source.sessionFile &&
			(!mem.sessionFile || normalizePathKey(mem.sessionFile) !== normalizePathKey(source.sessionFile))
		) {
			return undefined;
		}
		return captureQuickAskConversation(mem.title, mem.sessionFile, mem.messages, mem.cwd);
	}
	if (!source.sessionFile || !lookup.readFromDisk) return undefined;
	const disk = await lookup.readFromDisk(source);
	signal.throwIfAborted();
	return disk
		? captureQuickAskConversation(disk.title, disk.sessionPath ?? source.sessionFile, disk.messages, disk.cwd)
		: undefined;
}

export interface QuickAskStatelessPromptOptions {
	/** 原始设置对象（用于提取 quickAskModel / quickAskThinking 等） */
	rawSettings: Record<string, unknown>;
	/** 当用户未单独配置 quickAskModel 时回退的模型 spec（provider/id） */
	fallbackModelSpec: string;
	/** 当前默认驱动 id（用于判断是否默认走 ephemeralDriver） */
	defaultDriverId?: string;
	agentDir: string;
	systemPrompt: string;
	userPrompt: string;
	signal: AbortSignal;
	maxTokens?: number;
	/** 当模型属于 agy/agy-acp 或无可用 API 模型时，交给宿主提供的临时无历史通道执行 */
	runEphemeral?: (params: { isAgySpec: boolean; specModelId: string; thinkingLevel: string }) => Promise<string | null>;
}

/**
 * 复用随手问（QuickAsk）配置与无状态通道执行单轮零工具提示（如 Commit Message 生成）：
 * - 优先使用纯 API 无状态 `createQuickAskRuntime().completeSimple`（物理零工具）；
 * - 若为 `agy` / `agy-acp` 或未命中 API 模型，则交由宿主 `runEphemeral` 回调处理。
 */
export async function runQuickAskStatelessPrompt(options: QuickAskStatelessPromptOptions): Promise<string> {
	const qaSettings = normalizeQuickAskSettings(options.rawSettings);
	const spec = qaSettings.quickAskModel ?? options.fallbackModelSpec;
	const slash = spec.indexOf("/");
	const specProvider = slash > 0 ? spec.slice(0, slash) : "";
	const specModelId = slash > 0 ? spec.slice(slash + 1) : spec;
	const isAgySpec = specProvider === "agy-acp" || specProvider === "agy";

	if (!isAgySpec && slash > 0) {
		const runtime = await createQuickAskRuntime(options.agentDir, options.signal);
		const model = runtime.getModel(specProvider, specModelId);
		if (model) {
			const msg = await runtime.completeSimple(
				model,
				{
					systemPrompt: options.systemPrompt,
					messages: [
						{
							role: "user",
							timestamp: Date.now(),
							content: [{ type: "text", text: options.userPrompt }],
						},
					],
				},
				{
					signal: options.signal,
					maxTokens: options.maxTokens ?? 16384,
					sessionId: modelSessionId(),
					// 与随手问主链路对齐：开启思考档位时向 SDK 透传 reasoning
					...(qaSettings.quickAskThinking !== "off" ? { reasoning: qaSettings.quickAskThinking } : {}),
				},
			);
			if (msg.stopReason === "error" || msg.stopReason === "aborted") {
				throw new Error(msg.errorMessage || `Model terminated abnormally (${msg.stopReason})`);
			}
			const text = msg.content
				.filter((b) => b.type === "text")
				.map((b) => (b as { text?: string }).text ?? "")
				.join("\n");
			if (!text.trim()) {
				// 命中了独立 API 模型但正文为空（例如思考阶段耗尽预算），禁止再误回退到 agy-acp
				throw new Error(`Model ${specProvider}/${specModelId} returned an empty response`);
			}
			return text;
		} else if (qaSettings.quickAskModel) {
			throw new Error(`Model not found: ${qaSettings.quickAskModel}`);
		}
	}

	if (options.runEphemeral) {
		const text = await options.runEphemeral({
			isAgySpec: isAgySpec || options.defaultDriverId === "agy-acp",
			specModelId,
			thinkingLevel: qaSettings.quickAskThinking,
		});
		if (text) return text;
	}

	return "";
}
