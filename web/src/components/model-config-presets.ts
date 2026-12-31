import type { UiModelConfigEntry, UiProviderConfig, UiThinkingLevelMap } from "../types";
import type { MessageKey } from "../i18n/catalog";
import { isI18nLocaleLoaded, loadI18nLocale, translateForLocale } from "../i18n";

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
 * `tag` 存的是标签 key（如 `presetTagOfficial`），不是展示文案：`getPresetTagLabel` 把它交给 `t(...)`。
 * 旧版本曾直接写入中文标签（已随预设持久化），`getPresetTagLabel` 会按字典原文回认，保持向后兼容。
 * 品牌名用厂商自己的英文写法（智谱 Zhipu、硅基流动 SiliconFlow），不随界面语言改写。
 */
export const QUICK_PRESETS: QuickProviderPreset[] = [
	{
		id: "openai",
		name: "OpenAI",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "anthropic",
		name: "Anthropic",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "google",
		name: "Google Gemini",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "dashscope",
		name: "Alibaba Cloud Bailian (CN)",
		api: "openai-completions",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "dashscope-intl",
		name: "Alibaba Cloud Bailian (Singapore)",
		api: "openai-completions",
		baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "minimax-cn",
		name: "MiniMax (CN)",
		api: "anthropic-messages",
		baseUrl: "https://api.minimax.cn/anthropic",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "minimax",
		name: "MiniMax (International)",
		api: "anthropic-messages",
		baseUrl: "https://api.minimax.io/anthropic",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "mistral",
		name: "Mistral",
		api: "openai-completions",
		baseUrl: "https://api.mistral.ai/v1",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "groq",
		name: "Groq",
		api: "openai-completions",
		baseUrl: "https://api.groq.com/openai/v1",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "xai",
		name: "xAI",
		api: "openai-completions",
		baseUrl: "https://api.x.ai/v1",
		authHeader: true,
		tag: "presetTagOfficial",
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
		tag: "presetTagOfficial",
	},
	{
		id: "openrouter",
		name: "OpenRouter",
		api: "openai-completions",
		baseUrl: "https://openrouter.ai/api/v1",
		authHeader: true,
		tag: "presetTagAggregator",
	},
	{
		id: "moonshot",
		name: "Moonshot (Kimi)",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.cn/v1",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "zhipu",
		name: "Zhipu GLM",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		authHeader: true,
		tag: "presetTagOfficial",
	},
	{
		id: "siliconflow",
		name: "SiliconFlow",
		api: "openai-completions",
		baseUrl: "https://api.siliconflow.cn/v1",
		authHeader: true,
		tag: "presetTagCloud",
	},
	{
		id: "ollama",
		name: "Ollama",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:11434/v1",
		authHeader: true,
		tag: "presetTagLocal",
	},
	{
		id: "vllm",
		name: "vLLM / LM Studio",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:8000/v1",
		authHeader: true,
		tag: "presetTagLocal",
	},
	{
		id: "antigravity",
		name: "Antigravity (OpenAI)",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:8045/v1",
		authHeader: true,
		tag: "presetTagProxy",
	},
	{
		id: "antigravity-anthropic",
		name: "Antigravity (Anthropic)",
		api: "anthropic-messages",
		baseUrl: "http://127.0.0.1:8045",
		authHeader: true,
		tag: "presetTagProxy",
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

/** 预设标签 key 全集（供旧版持久化的中文标签反向识别） */
const PRESET_TAG_KEYS = [
	"presetTagOfficial",
	"presetTagAggregator",
	"presetTagCloud",
	"presetTagLocal",
	"presetTagProxy",
] as const satisfies ReadonlyArray<MessageKey>;

/**
 * 标签 key（或旧版持久化的中文标签）→ 当前语言的展示文案；未知标签原样返回。
 * 中文旧值用字典原文（`zh[key]`）回认，源码里因此不必再对着写死的中文比较。
 */
export function getPresetTagLabel(tag: string, t: (k: any) => string): string {
	const key = PRESET_TAG_KEYS.find((item) => item === tag || translateForLocale("zh", item) === tag);
	// 英文界面首屏只加载 en 词典；旧版中文标签回认需要 zh 词典时再按需补载，完成后 Provider 重渲染即可命中
	if (!key && /[\u4e00-\u9fff]/.test(tag) && !isI18nLocaleLoaded("zh")) void loadI18nLocale("zh");
	return key ? t(key) : tag;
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
