/**
 * Antigravity (agy) 原生驱动模型/思考档位/配额纯逻辑子模块：
 * - 模型标识解析（AgyModelOrAlias → 原始模型 id）；
 * - 思考档位变体匹配、档位整数映射与单会话 cascadeConfig 构建；
 * - 配额响应提取与兜底文本格式化。
 * 全部为无状态纯逻辑，不引入 I/O 或子进程调用。
 */
import { AgyPermissionPreset, type AgyModelOrAlias, slugifyAgyModelLabel } from "../agy-connect-client.js";
import type { AgyUsageData } from "./agy.js";

/** 原生驱动可用的思考档位全集 */
export const AGY_NATIVE_THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"];

/** 思考档位 → proto CompletionConfiguration.thinking_level int32（0=UNSPECIFIED,1=LOW,2=MEDIUM,3=HIGH,4=MINIMAL,5=XHIGH） */
export const AGY_THINKING_LEVEL_TO_INT: Record<string, number> = {
	minimal: 4,
	low: 1,
	medium: 2,
	high: 3,
	xhigh: 5,
	max: 5,
};

/** 单会话权限模式 → proto AgentPermissionPreset 数值映射（仅走 cascadeConfig 覆盖，不污染全局） */
export const AGY_PERMISSION_PRESET_BY_MODE: Record<string, number> = {
	default: AgyPermissionPreset.DEFAULT,
	plan: AgyPermissionPreset.REQUEST_REVIEW,
	bypassPermissions: AgyPermissionPreset.TURBO,
	acceptEdits: AgyPermissionPreset.VETTED,
	autoPick: AgyPermissionPreset.AUTO,
};

/** 读取普通对象记录（非对象或数组返回 undefined） */
export function readRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** 从 `AgyModelOrAlias` 中解析可用于展示/路由的原始模型标识 */
export function resolveModelOrAliasId(modelOrAlias: AgyModelOrAlias | undefined): string {
	if (!modelOrAlias) return "";
	if (typeof modelOrAlias.model === "string" && modelOrAlias.model.trim()) return modelOrAlias.model.trim();
	if (typeof modelOrAlias.alias === "string" && modelOrAlias.alias.trim()) return modelOrAlias.alias.trim();
	return "";
}

/**
 * 将同族模型 ID 的点号版本号统一转为横杠（如 `claude-sonnet-5.5-low` → `claude-sonnet-5-5-low`、
 * `gemini-3.8-flash-medium` → `gemini-3-8-flash-medium`）；含 `/` 的网关模型原样返回。
 */
export function normalizeAgyModelVersionPunctuation(modelId: string): string {
	const trimmed = (modelId ?? "").trim().toLowerCase();
	if (!trimmed || trimmed.includes("/")) return trimmed;
	return trimmed.replace(/(\d)\.(\d)/g, "$1-$2");
}

/**
 * 计算原生 Antigravity 模型的跨协议规范别名键（单源，供 agy-native 与 universal-model-stats 共用），
 * 双向兼容 Antigravity CLI（agy-acp）与共享 language server（agy-native）之间的已知命名差异：
 * - 点号/横杠版本号互转（`claude-sonnet-5.5-low` ↔ `claude-sonnet-5-5-low`、`gemini-3.8-flash-medium` ↔ `gemini-3-8-flash-medium`）
 * - Gemini 主版本号段（`gemini-4-neon-*` ↔ `gemini-neon-*`、`gemini-4-carbon-*` ↔ `gemini-carbon-*`、
 *   `gemini-4-hydrogen-*` ↔ `gemini-hydrogen-*`、`gemini-4-argon-*` ↔ `gemini-argon-*`、`gemini-4-helium-*` ↔ `gemini-helium-*`）
 * - Orchestrator 前缀（`gemini-pro-orchestrator-neon` ↔ `orchestrator-neon`、`gemini-pro-orchestrator` ↔ `orchestrator-carbon`）
 * 仅对原生扁平 ID 生效（含 `/` 的网关模型或空串返回 null）。
 */
export function canonicalAgyModelAliasKey(modelId: string): string | null {
	const normalized = normalizeAgyModelVersionPunctuation(modelId);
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

/**
 * 在在线模型解析表中按单源顺序查找模型别名：
 * 1) 精确命中 `bare` / `raw`（及其小写形式）；
 * 2) 点号版本号归一（如 `claude-sonnet-5.5-low` → `claude-sonnet-5-5-low`）；
 * 3) 跨协议规范别名键（兼容 `gemini-4-<codename>-*` ↔ `gemini-<codename>-*`、`gemini-pro-orchestrator*` ↔ `orchestrator-*` 等）。
 * 绝不模糊猜测跨代号或跨档位模型。
 */
export function lookupAgyModelAlias(
	modelAliasMap: ReadonlyMap<string, AgyModelOrAlias>,
	raw: string,
	bare: string,
): AgyModelOrAlias | undefined {
	const bareTrim = (bare ?? "").trim();
	const rawTrim = (raw ?? "").trim();
	const direct =
		(bareTrim ? modelAliasMap.get(bareTrim) : undefined) ?? (rawTrim ? modelAliasMap.get(rawTrim) : undefined);
	if (direct) return direct;

	const bareLower = bareTrim.toLowerCase();
	const rawLower = rawTrim.toLowerCase();
	const lowerDirect =
		(bareLower && bareLower !== bareTrim ? modelAliasMap.get(bareLower) : undefined) ??
		(rawLower && rawLower !== rawTrim ? modelAliasMap.get(rawLower) : undefined);
	if (lowerDirect) return lowerDirect;

	const dashBare = normalizeAgyModelVersionPunctuation(bareTrim);
	if (dashBare && dashBare !== bareLower) {
		const dashHit = modelAliasMap.get(dashBare);
		if (dashHit) return dashHit;
	}

	const canonicalKey = canonicalAgyModelAliasKey(bareTrim);
	if (canonicalKey && canonicalKey !== bareLower && canonicalKey !== dashBare) {
		return modelAliasMap.get(canonicalKey);
	}
	return undefined;
}

/** 思考档位变体匹配所需的驱动上下文（模型配置快照与展示 ID 解析器） */
export interface AgyThinkingVariantContext {
	cachedModelConfigs: ReadonlyArray<{ label: string; modelOrAlias: AgyModelOrAlias }>;
	resolveDisplayModelId: (model: AgyModelOrAlias | null | undefined) => string;
}

/** 将思考档位映射为 proto CompletionConfiguration.thinking_level（off/未知返回 undefined） */
export function resolveThinkingLevelInt(level: string | null | undefined): number | undefined {
	const normalized = (level || "").trim().toLowerCase();
	if (!normalized || normalized === "off") return undefined;
	const mapped = AGY_THINKING_LEVEL_TO_INT[normalized];
	return typeof mapped === "number" ? mapped : undefined;
}

/**
 * 从模型标识、展示名或 AgyModelOrAlias 中提取内置思考档位后缀（唯一判定单源）。
 * 例如 "agy/gemini-4-hydrogen-low" / "Gemini 4 Hydrogen (Low)" / 对应枚举 → "low"；
 * 无内置档位后缀则返回 undefined。
 */
export function resolveExplicitThinkingVariant(
	target: string | AgyModelOrAlias | null | undefined,
	ctx: AgyThinkingVariantContext,
): string | undefined {
	if (!target) return undefined;
	const parseText = (text: string): string | undefined => {
		const trimmed = text.trim();
		if (!trimmed) return undefined;
		const paren = /\((minimal|low|medium|high|xhigh|max|extra high)\)\s*$/i.exec(trimmed);
		if (paren) {
			const norm = paren[1].toLowerCase();
			return norm === "extra high" ? "xhigh" : norm;
		}
		const noNs = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
		const suffix = /(?:^|[-_:])(minimal|low|medium|high|xhigh|max)$/i.exec(noNs);
		return suffix ? suffix[1].toLowerCase() : undefined;
	};

	if (typeof target !== "string") {
		const rawId = resolveModelOrAliasId(target);
		if (!rawId) return undefined;
		const current = ctx.cachedModelConfigs.find((entry) => resolveModelOrAliasId(entry.modelOrAlias) === rawId);
		if (current?.label) {
			const fromLabel = parseText(current.label);
			if (fromLabel) return fromLabel;
		}
		return parseText(ctx.resolveDisplayModelId(target) || rawId);
	}

	const trimmed = target.trim();
	if (!trimmed) return undefined;
	const direct = parseText(trimmed);
	if (direct) return direct;
	const normalized = trimmed.toLowerCase();
	const stripped = normalized.startsWith("agy/") ? normalized.slice(4) : normalized;
	const matched = ctx.cachedModelConfigs.find((entry) => {
		const raw = resolveModelOrAliasId(entry.modelOrAlias)?.toLowerCase() ?? "";
		const label = entry.label.trim().toLowerCase();
		const slug = slugifyAgyModelLabel(entry.label).toLowerCase();
		return raw === normalized || raw === stripped || label === normalized || slug === normalized || slug === stripped;
	});
	if (matched?.label) {
		return parseText(matched.label);
	}
	return undefined;
}

/** 判断当前模型是否已显式自带思考档位后缀 */
export function hasExplicitThinkingVariant(base: AgyModelOrAlias | null, ctx: AgyThinkingVariantContext): boolean {
	return Boolean(resolveExplicitThinkingVariant(base, ctx));
}

/** 构建单会话 cascadeConfig：严格尊重用户所选模型，绝不暗中替换为其他变体；仅无内置档位后缀的模型透传 thinkingLevel */
export function buildCascadeConfig(params: {
	requestedModel: AgyModelOrAlias | null;
	thinkingLevel: string;
	permissionMode: string;
	variantContext: AgyThinkingVariantContext;
}): Record<string, unknown> {
	const { requestedModel, thinkingLevel, permissionMode, variantContext } = params;
	const plannerConfig: Record<string, unknown> = {};
	if (requestedModel) plannerConfig.requestedModel = requestedModel;
	const thinkingInt = resolveThinkingLevelInt(thinkingLevel);
	if (typeof thinkingInt === "number" && !hasExplicitThinkingVariant(requestedModel, variantContext)) {
		plannerConfig.completionConfigOverride = { thinkingLevel: thinkingInt };
	}
	const preset = AGY_PERMISSION_PRESET_BY_MODE[permissionMode] ?? AgyPermissionPreset.TURBO;
	const config: Record<string, unknown> = {
		toolConfig: { permissionConfig: { effectivePermissionPreset: preset } },
	};
	if (Object.keys(plannerConfig).length > 0) config.plannerConfig = plannerConfig;
	return config;
}

/** 从 RequestAgentQuota 响应中提取标准配额结构（groups） */
export function extractAgyUsageData(raw: unknown): AgyUsageData | null {
	const rec = readRecord(raw);
	if (!rec) return null;
	const candidates = [rec, readRecord(rec.data), readRecord(rec.quota), readRecord(rec.usage)];
	for (const candidate of candidates) {
		if (candidate && Array.isArray(candidate.groups)) return candidate as AgyUsageData;
	}
	return null;
}

/** 兜底格式化非 groups 结构的配额响应（仅在服务端返回 buckets/quotas 时输出，不伪造数据） */
export function formatQuotaFallbackText(raw: Record<string, unknown>): string {
	const list = Array.isArray(raw.buckets)
		? raw.buckets
		: Array.isArray(raw.quotas)
			? raw.quotas
			: Array.isArray(raw.quotaBuckets)
				? raw.quotaBuckets
				: [];
	const lines: string[] = [];
	for (const item of list) {
		const bucket = readRecord(item);
		if (!bucket) continue;
		const label =
			(typeof bucket.name === "string" && bucket.name) || (typeof bucket.id === "string" && bucket.id) || "Quota";
		const frac =
			typeof bucket.remainingFraction === "number"
				? bucket.remainingFraction
				: typeof bucket.remaining_fraction === "number"
					? bucket.remaining_fraction
					: undefined;
		const pct = typeof frac === "number" ? `${(Math.max(0, Math.min(1, frac)) * 100).toFixed(2)}%` : "—";
		const reset =
			typeof bucket.resetTime === "string"
				? `（重置：${bucket.resetTime}）`
				: typeof bucket.reset_time === "string"
					? `（重置：${bucket.reset_time}）`
					: "";
		lines.push(`- **${label}**: ${pct} ${reset}`.trim());
	}
	return lines.join("\n");
}
