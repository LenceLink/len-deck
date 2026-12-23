import { readModelsJson } from "../model-resolver.js";
import type { UniversalConversation } from "./universal-types.js";

/**
 * universal 引擎的模型与统计纯计算辅助模块：
 * 只做模型 ID 归一化、模型信息解析、上下文用量与 token/费用重算，
 * 不持有会话状态、不参与流式与并发状态机。
 */

/**
 * 将同族扁平模型 ID 的点号版本号统一转为横杠（如 `claude-sonnet-5.5-low` → `claude-sonnet-5-5-low`、
 * `gemini-3.8-flash-medium` → `gemini-3-8-flash-medium`）；含 `/` 的网关模型原样返回。
 */
export function normalizeModelVersionPunctuation(modelId: string): string {
	const trimmed = (modelId ?? "").trim().toLowerCase();
	if (!trimmed || trimmed.includes("/")) return trimmed;
	return trimmed.replace(/(\d)\.(\d)/g, "$1-$2");
}

/**
 * 计算同族扁平模型 ID 的跨协议规范别名键（单源，供 universal-model-stats 与驱动层共用）：
 * - 点号/横杠版本号互转（`claude-sonnet-5.5-low` ↔ `claude-sonnet-5-5-low`、`gemini-3.8-flash-medium` ↔ `gemini-3-8-flash-medium`）
 * - Gemini 主版本号段（`gemini-4-neon-*` ↔ `gemini-neon-*` 等）
 * - Orchestrator 前缀（`gemini-pro-orchestrator-neon` ↔ `orchestrator-neon`、`gemini-pro-orchestrator` ↔ `orchestrator-carbon`）
 * 仅对扁平 ID 生效（含 `/` 的网关模型或空串返回 null）。
 */
export function canonicalModelAliasKey(modelId: string): string | null {
	const normalized = normalizeModelVersionPunctuation(modelId);
	if (!normalized || normalized.includes("/")) return null;
	if (normalized === "gemini-pro-orchestrator") return "orchestrator-carbon";
	if (normalized.startsWith("gemini-pro-orchestrator-")) {
		const suffix = normalized.slice("gemini-pro-".length);
		return suffix || null;
	}
	const geminiVer = /^gemini-\d+(?:-\d+)?-([a-z][a-z0-9-]*)$/.exec(normalized);
	if (geminiVer) {
		return `gemini-${geminiVer[1]}`;
	}
	return normalized;
}

/** 模型信息最小结构（与 universal-session 内 modelsMap 的值保持一致） */
export interface UniversalModelInfo {
	id: string;
	name: string;
	provider: string;
	vision: boolean;
	contextWindow?: number;
	credits?: string;
}

/** 提取指定会话最后一次使用的模型 ID（优先 conv.lastModel，缺省时回溯最后一条 assistant 消息） */
export function resolveConversationModelId(conv: UniversalConversation | null | undefined): string {
	if (!conv) return "";
	if (typeof conv.lastModel === "string" && conv.lastModel.trim()) {
		return conv.lastModel.trim();
	}
	if (Array.isArray(conv.messages)) {
		for (let i = conv.messages.length - 1; i >= 0; i--) {
			const m = conv.messages[i];
			if (m && m.role === "assistant" && typeof m.model === "string" && m.model.trim()) {
				return m.model.trim();
			}
		}
	}
	return "";
}

/**
 * 将模型 ID 归一化为当前 driver 的规范标识：
 * - claude-code 做退役版本归一化；
 * - agy / agy-acp / agy-quick 同族跨模式共用会话时，将 agy/xxx、agy-acp/xxx、agy-quick/xxx 或裸名统一映射到当前 driver.id 前缀。
 */
export function normalizeModelForDriver(
	rawModel: string,
	driverId: string,
	modelsMap: Map<string, UniversalModelInfo>,
	normalizeClaudeModelId: (modelId: string) => string,
): string {
	let targetModel = (rawModel ?? "").trim();
	if (!targetModel) return "";
	if (driverId === "claude-code") {
		return normalizeClaudeModelId(targetModel);
	}
	const isAgyDriver = driverId === "agy" || driverId === "agy-acp";
	if (!isAgyDriver) return targetModel;

	const slash = targetModel.indexOf("/");
	const prefix = slash >= 0 ? targetModel.slice(0, slash) : "";
	const bareId = slash >= 0 ? targetModel.slice(slash + 1) : targetModel;
	if (!bareId) return targetModel;

	const isAgyPrefix =
		prefix === "" || prefix === "agy" || prefix === "agy-acp" || prefix === "agy-quick" || prefix === "agy-q";
	if (!isAgyPrefix) return targetModel;

	const canonical = `${driverId}/${bareId}`;
	if (modelsMap.has(canonical)) return canonical;
	if (modelsMap.has(targetModel)) return targetModel;
	if (modelsMap.has(bareId)) return canonical;
	// 双向兼容 CLI（agy-acp）与 language server（agy-native）间的命名差异（版本号增删、点/横杠、orchestrator 前缀）；
	// 仅在当前 driverId 的在线模型表中唯一命中时才归一化，多版本共存绝不猜测。
	const dashBare = normalizeModelVersionPunctuation(bareId);
	if (dashBare && dashBare !== bareId) {
		const dashCanonical = `${driverId}/${dashBare}`;
		if (modelsMap.has(dashCanonical) || modelsMap.has(dashBare)) {
			return dashCanonical;
		}
	}
	const targetAliasKey = canonicalModelAliasKey(bareId);
	if (targetAliasKey) {
		let uniqueMatchedCanonical: string | null = null;
		let ambiguous = false;
		const driverPrefix = `${driverId}/`;
		for (const [key, info] of modelsMap.entries()) {
			let entryBare = "";
			if (key.startsWith(driverPrefix)) {
				entryBare = info?.id || key.slice(driverPrefix.length);
			} else if (!key.includes("/") && (!info?.provider || info.provider === driverId)) {
				entryBare = info?.id || key;
			} else {
				continue;
			}
			if (canonicalModelAliasKey(entryBare) === targetAliasKey) {
				const candidate = `${driverId}/${entryBare}`;
				if (uniqueMatchedCanonical === null) {
					uniqueMatchedCanonical = candidate;
				} else if (uniqueMatchedCanonical !== candidate) {
					ambiguous = true;
					break;
				}
			}
		}
		if (uniqueMatchedCanonical && !ambiguous) {
			return uniqueMatchedCanonical;
		}
	}
	// listModels 尚未完成时，同族前缀统一归一化到当前 driver.id，避免跨 agy/agy-acp 切回后 UI 匹配不到模型项
	return prefix ? canonical : bareId;
}

/**
 * 格式化写入 assistant 消息的 model 字段：
 * agy-quick 复用 AgyAcpDriver（driver.id="agy-acp"），消息落盘时将 agy-acp/ 前缀替换为 agy-quick/，
 * 以便实时展示与跨引擎查看历史消息时准确区分实际使用的引擎与模型。
 */
export function formatMessageModelForEngine(model: string | undefined, engine: string): string | undefined {
	if (!model) return model;
	if (engine === "agy-quick" && model.startsWith("agy-acp/")) {
		return `agy-quick/${model.slice("agy-acp/".length)}`;
	}
	if (engine === "agy-q" && model.startsWith("agy/")) {
		return `agy-q/${model.slice("agy/".length)}`;
	}
	return model;
}

/** 按归一化后的模型 ID 解析模型信息，未命中动态列表时按 provider/bare id 兜底 */
export function resolveModelInfoById(
	modelId: string,
	normalizeModel: (rawModel: string) => string,
	modelsMap: Map<string, UniversalModelInfo>,
	driverId: string,
): UniversalModelInfo {
	const normalized = normalizeModel(modelId) || modelId;
	const found = modelsMap.get(normalized) ?? modelsMap.get(modelId);
	if (found) return found;

	if (normalized.includes("/")) {
		const slash = normalized.indexOf("/");
		const provider = normalized.slice(0, slash);
		const bareId = normalized.slice(slash + 1);
		return {
			id: bareId,
			name: bareId,
			provider,
			vision: true,
		};
	}

	return {
		id: normalized,
		name: normalized === "deepseek-v4-flash" ? "DeepSeek V4 Flash" : normalized,
		provider: driverId === "dsh" ? "deepseek" : driverId,
		vision: true,
	};
}

/**
 * 流式期间收到上下文占用更新时立即写入会话 stats
 */
export function applyContextUsageUpdate(
	conv: UniversalConversation,
	usage: { contextTokens?: number; contextWindow?: number },
	fallbackWin: number | undefined,
	resolveDefaultWindow: () => number,
): void {
	const nextWin =
		typeof usage.contextWindow === "number" && usage.contextWindow > 0
			? usage.contextWindow
			: conv.stats?.contextUsage?.contextWindow || fallbackWin || resolveDefaultWindow();
	if (!conv.stats) {
		conv.stats = {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: nextWin, percent: null },
		};
	}
	const nextTokens =
		typeof usage.contextTokens === "number" && usage.contextTokens > 0
			? usage.contextTokens
			: (conv.stats.contextUsage?.tokens ?? null);
	conv.stats.contextUsage = {
		tokens: nextTokens,
		contextWindow: nextWin,
		percent: nextTokens !== null && nextWin > 0 ? Math.min(100, Math.round((nextTokens / nextWin) * 100)) : null,
	};
}

/**
 * 截断、回滚或分叉消息列表后，按剩余消息重算会话累计 token、费用与上下文占用，防止残留已回退轮次的旧统计
 */
export function recalculateStatsFromMessages(conv: UniversalConversation, defaultContextWindow: number): void {
	const win = conv.stats?.contextUsage?.contextWindow || defaultContextWindow;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cost = 0;
	let lastCtxTokens: number | null = null;

	for (const m of conv.messages) {
		if (m.role !== "assistant") continue;
		const u = m.usage;
		if (u) {
			input += u.inputTokens ?? 0;
			output += u.outputTokens ?? 0;
			cacheRead += u.cacheReadTokens ?? 0;
			cacheWrite += u.cacheWriteTokens ?? 0;
			cost += u.costUSD ?? 0;
		}
		// 多步工具调用以最后一步的请求上下文为准，避免把同轮多步输入重复叠加为上下文窗口大小
		const lastStep =
			Array.isArray(m.stepUsages) && m.stepUsages.length > 0 ? m.stepUsages[m.stepUsages.length - 1] : undefined;
		const ctxSource = lastStep ?? u;
		if (ctxSource) {
			const stepTotal =
				(ctxSource.inputTokens ?? 0) +
				(ctxSource.cacheReadTokens ?? 0) +
				(ctxSource.cacheWriteTokens ?? 0) +
				(ctxSource.outputTokens ?? 0);
			if (stepTotal > 0) {
				lastCtxTokens = stepTotal;
			}
		}
	}

	conv.stats = {
		tokens: {
			input,
			output,
			cacheRead,
			cacheWrite,
			total: input + output + cacheRead + cacheWrite,
		},
		cost,
		contextUsage: {
			tokens: lastCtxTokens,
			contextWindow: win,
			percent: lastCtxTokens !== null && win > 0 ? Math.min(100, Math.round((lastCtxTokens / win) * 100)) : null,
		},
	};
}

/** 解析当前模型的上下文窗口：优先 models.json 配置，其次 driver 上报，最后按引擎族回退 */
export function resolveCurrentModelContextWindow(
	agentDir: string,
	currentModel: string,
	driver: { id: string; getContextWindow?(): number | undefined },
): number {
	const { providers } = readModelsJson(agentDir);
	for (const p of Object.values(providers)) {
		if (Array.isArray(p.models)) {
			for (const m of p.models) {
				const row = m as Record<string, unknown>;
				if (typeof row.id === "string" && (row.id === currentModel || currentModel.endsWith(`/${row.id}`))) {
					if (typeof row.contextWindow === "number" && row.contextWindow > 0) {
						return row.contextWindow;
					}
				}
			}
		}
	}
	const driverWin = typeof driver.getContextWindow === "function" ? driver.getContextWindow() : undefined;
	if (typeof driverWin === "number" && driverWin > 0) {
		return driverWin;
	}
	if (driver.id === "agy" || driver.id === "agy-acp") {
		const bare = currentModel.includes("/") ? currentModel.slice(currentModel.indexOf("/") + 1) : currentModel;
		if (/^(?:claude-|gpt-oss-)/i.test(bare)) {
			return 200_000;
		}
		return 1_048_576;
	}
	return 200_000;
}
