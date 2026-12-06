import type { UiModelConfigEntry, UiProviderConfig, UiThinkingLevelMap } from "../types";

export const API_TYPES = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

export interface QuickProviderPreset {
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	authHeader: boolean;
	apiKey?: string;
	tag?: string;
}

/**
 * `tag` values below are stable enum ids (persisted with saved presets), not UI text:
 * `getPresetTagLabel` maps them to `presetTag*` keys, and brand names (`智谱 GLM`,
 * `硅基流动`) stay verbatim. The hardcoded-string guard therefore records them as
 * reason `data` instead of migrating them.
 */
export const QUICK_PRESETS: QuickProviderPreset[] = [
	{
		id: "openai",
		name: "OpenAI",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "anthropic",
		name: "Anthropic",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "google",
		name: "Google Gemini",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "dashscope",
		name: "Alibaba Cloud Bailian (CN)",
		api: "openai-completions",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "dashscope-intl",
		name: "Alibaba Cloud Bailian (Singapore)",
		api: "openai-completions",
		baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "minimax-cn",
		name: "MiniMax (CN)",
		api: "anthropic-messages",
		baseUrl: "https://api.minimax.cn/anthropic",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "minimax",
		name: "MiniMax (International)",
		api: "anthropic-messages",
		baseUrl: "https://api.minimax.io/anthropic",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "mistral",
		name: "Mistral",
		api: "openai-completions",
		baseUrl: "https://api.mistral.ai/v1",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "groq",
		name: "Groq",
		api: "openai-completions",
		baseUrl: "https://api.groq.com/openai/v1",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "xai",
		name: "xAI",
		api: "openai-completions",
		baseUrl: "https://api.x.ai/v1",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "magpie",
		name: "Magpie",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:3425/v1",
		authHeader: true,
		apiKey: "magpie",
	},
	{
		id: "deepseek",
		name: "DeepSeek",
		api: "openai-completions",
		baseUrl: "https://api.deepseek.com/v1",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "openrouter",
		name: "OpenRouter",
		api: "openai-completions",
		baseUrl: "https://openrouter.ai/api/v1",
		authHeader: true,
		tag: "聚合",
	},
	{
		id: "moonshot",
		name: "Moonshot (Kimi)",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.cn/v1",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "zhipu",
		name: "智谱 GLM",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		authHeader: true,
		tag: "官方",
	},
	{
		id: "siliconflow",
		name: "硅基流动",
		api: "openai-completions",
		baseUrl: "https://api.siliconflow.cn/v1",
		authHeader: true,
		tag: "云端",
	},
	{
		id: "ollama",
		name: "Ollama",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:11434/v1",
		authHeader: true,
		tag: "本地",
	},
	{
		id: "vllm",
		name: "vLLM / LM Studio",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:8000/v1",
		authHeader: true,
		tag: "本地",
	},
	{
		id: "antigravity",
		name: "Antigravity (OpenAI)",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:8045/v1",
		authHeader: true,
		tag: "反代",
	},
	{
		id: "antigravity-anthropic",
		name: "Antigravity (Anthropic)",
		api: "anthropic-messages",
		baseUrl: "http://127.0.0.1:8045",
		authHeader: true,
		tag: "反代",
	},
];

export const CTX_PRESETS = [
	{ label: "8K", value: "8192" },
	{ label: "16K", value: "16384" },
	{ label: "32K", value: "32768" },
	{ label: "64K", value: "65536" },
	{ label: "128K", value: "131072" },
	{ label: "200K", value: "200000" },
	{ label: "1M", value: "1000000" },
];

export const MAX_TOKENS_PRESETS = [
	{ label: "2K", value: "2048" },
	{ label: "4K", value: "4096" },
	{ label: "8K", value: "8192" },
	{ label: "16K", value: "16384" },
	{ label: "32K", value: "32768" },
	{ label: "64K", value: "65536" },
];

export function getPresetTagLabel(tag: string, t: (k: any) => string): string {
	switch (tag) {
		case "官方":
			return t("presetTagOfficial");
		case "聚合":
			return t("presetTagAggregator");
		case "云端":
			return t("presetTagCloud");
		case "本地":
			return t("presetTagLocal");
		case "反代":
			return t("presetTagProxy");
		default:
			return tag;
	}
}

export interface DraftModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: "text" | "text-image";
	contextWindow: string;
	maxTokens: string;
	thinkingLevelMap?: UiThinkingLevelMap;
	compat?: Record<string, unknown>;
	customExtraBody?: string;
	src?: string;
}

export interface Draft {
	providerId: string;
	enabled: boolean;
	name: string;
	api: string;
	baseUrl: string;
	apiKey: string;
	hasApiKey: boolean;
	authHeader: boolean;
	models: DraftModel[];
}

export const emptyModel = (): DraftModel => ({
	id: "",
	name: "",
	reasoning: false,
	input: "text",
	contextWindow: "",
	maxTokens: "",
});

/** 将新采纳的模型列表合并到现有模型草稿中：已有模型仅补全缺失的参数，新模型追加到末尾 */
export function mergeAdoptedModels(existing: DraftModel[], selected: UiModelConfigEntry[]): DraftModel[] {
	const selectedById = new Map<string, UiModelConfigEntry>();
	for (const s of selected) {
		const id = s.id.trim();
		if (id) selectedById.set(id, s);
	}
	const mergedExisting = existing.map((m) => {
		const s = selectedById.get(m.id.trim());
		if (!s) return m;
		const hasThinkingMap = Boolean(m.thinkingLevelMap && Object.keys(m.thinkingLevelMap).length > 0);
		return {
			...m,
			name: m.name.trim() ? m.name : (s.name ?? ""),
			reasoning: m.reasoning || Boolean(s.reasoning),
			input: m.input === "text-image" || s.input?.includes("image") ? ("text-image" as const) : ("text" as const),
			contextWindow: m.contextWindow.trim() ? m.contextWindow : s.contextWindow ? String(s.contextWindow) : "",
			maxTokens: m.maxTokens.trim() ? m.maxTokens : s.maxTokens ? String(s.maxTokens) : "",
			...(!hasThinkingMap && s.thinkingLevelMap ? { thinkingLevelMap: s.thinkingLevelMap } : {}),
		};
	});
	const have = new Set(existing.map((m) => m.id.trim()));
	const adopted: DraftModel[] = selected
		.filter((s) => !have.has(s.id.trim()))
		.map((s) => ({
			id: s.id,
			name: s.name ?? "",
			reasoning: s.reasoning ?? false,
			input: s.input?.includes("image") ? "text-image" : "text",
			contextWindow: s.contextWindow ? String(s.contextWindow) : "",
			maxTokens: s.maxTokens ? String(s.maxTokens) : "",
			...(s.thinkingLevelMap ? { thinkingLevelMap: s.thinkingLevelMap } : {}),
		}));
	return mergedExisting.length === 0 ? adopted : [...mergedExisting, ...adopted];
}

export const emptyDraft = (): Draft => ({
	providerId: "",
	enabled: true,
	name: "",
	api: "openai-completions",
	baseUrl: "",
	apiKey: "",
	hasApiKey: false,
	authHeader: true,
	models: [emptyModel()],
});

export function toDraft(p: UiProviderConfig): Draft {
	return {
		providerId: p.providerId,
		enabled: p.enabled !== false,
		name: p.name ?? "",
		api: p.api ?? "openai-completions",
		baseUrl: p.baseUrl ?? "",
		apiKey: "",
		hasApiKey: p.hasApiKey ?? false,
		authHeader: p.authHeader ?? false,
		models: (p.models.length ? p.models : [emptyModel()]).map((m) => ({
			id: m.id,
			name: m.name ?? "",
			reasoning: m.reasoning ?? false,
			input: m.input?.includes("image") ? "text-image" : "text",
			contextWindow: m.contextWindow ? String(m.contextWindow) : "",
			maxTokens: m.maxTokens ? String(m.maxTokens) : "",
			...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
			...(m.compat ? { compat: m.compat } : {}),
			...(m.customExtraBody ? { customExtraBody: m.customExtraBody } : {}),
		})),
	};
}

export function parseEnrichHints(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of text.split("\n")) {
		const i = line.indexOf("=");
		if (i <= 0) continue;
		const k = line.slice(0, i).trim();
		const v = line.slice(i + 1).trim();
		if (k && v) out[k] = v;
	}
	return out;
}
