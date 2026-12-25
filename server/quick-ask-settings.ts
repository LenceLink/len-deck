import type { ThinkingLevel, QuickAskTranslateTarget, QuickAskTranslateStyle } from "./protocol.js";
import {
	DEFAULT_QUICK_ASK_TRANSLATE_PROMPT,
	MAX_QUICK_ASK_PROMPT_LENGTH,
	isValidQuickAskTranslatePrompt,
	parseFreeTranslateMode,
} from "../shared/quick-ask-translate.js";

export { DEFAULT_QUICK_ASK_TRANSLATE_PROMPT, MAX_QUICK_ASK_PROMPT_LENGTH };
export const DEFAULT_QUICK_ASK_EXPLAIN_PROMPT = "解释下: {{input}}";
const TRANSLATE_TARGETS = new Set<QuickAskTranslateTarget>([
	"auto",
	"zh-CN",
	"zh-TW",
	"en",
	"ja",
	"ko",
	"de",
	"fr",
	"es",
	"ru",
	"pt",
	"it",
	"tr",
]);
const TRANSLATE_STYLES = new Set<QuickAskTranslateStyle>(["natural", "literal", "technical"]);
const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);

export interface QuickAskSettings {
	quickAskEnabled: boolean;
	quickAskModel: string | null;
	quickAskThinking: ThinkingLevel;
	quickAskSystemPrompt: string;
	quickAskExplainPrompt: string;
	quickAskTranslateModel: string | null;
	quickAskTranslateThinking: ThinkingLevel;
	quickAskTranslateEnabled: boolean;
	quickAskTranslateTarget: QuickAskTranslateTarget;
	quickAskTranslateStyle: QuickAskTranslateStyle;
	quickAskTranslatePrompt: string;
	quickAskReferenceMenus: boolean;
	quickAskConversationScope: "recent" | "full";
	quickAskFolderScope: "listing" | "content";
}

export function mergeQuickAskSettings(
	current: Partial<Record<keyof QuickAskSettings, unknown>>,
	patch: Partial<Record<keyof QuickAskSettings, unknown>>,
): QuickAskSettings {
	const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
	return normalizeQuickAskSettings({ ...current, ...defined });
}

export const DEFAULT_QUICK_ASK_TRANSLATE_MODEL = "free/auto";

export function isQuickAskModel(value: unknown): value is string {
	return typeof value === "string" && /^[^\s/]+\/\S+$/.test(value) && value.length <= 512;
}

export function normalizeQuickAskSettings(value: Partial<Record<keyof QuickAskSettings, unknown>>): QuickAskSettings {
	const model = typeof value.quickAskModel === "string" ? value.quickAskModel.trim() : null;
	// 仅在字段缺失/undefined 时默认选免费机翻（free/auto）；显式 null（跟随主模型）与已有 AI 模型均保留。
	const hasTranslateModel = "quickAskTranslateModel" in value && value.quickAskTranslateModel !== undefined;
	const rawTranslateModel =
		typeof value.quickAskTranslateModel === "string" ? value.quickAskTranslateModel.trim() : null;
	const explainPrompt = value.quickAskExplainPrompt;
	const translatePrompt = value.quickAskTranslatePrompt;
	return {
		quickAskEnabled: typeof value.quickAskEnabled === "boolean" ? value.quickAskEnabled : true,
		quickAskModel: isQuickAskModel(model) && !parseFreeTranslateMode(model) ? model : null,
		quickAskThinking: THINKING_LEVELS.has(value.quickAskThinking as ThinkingLevel)
			? (value.quickAskThinking as ThinkingLevel)
			: "off",
		quickAskSystemPrompt:
			typeof value.quickAskSystemPrompt === "string" && value.quickAskSystemPrompt.length <= MAX_QUICK_ASK_PROMPT_LENGTH
				? value.quickAskSystemPrompt
				: "",
		quickAskExplainPrompt:
			typeof explainPrompt === "string" && explainPrompt.trim() && explainPrompt.length <= MAX_QUICK_ASK_PROMPT_LENGTH
				? explainPrompt
				: DEFAULT_QUICK_ASK_EXPLAIN_PROMPT,
		quickAskTranslateModel: hasTranslateModel
			? isQuickAskModel(rawTranslateModel)
				? rawTranslateModel
				: null
			: DEFAULT_QUICK_ASK_TRANSLATE_MODEL,
		quickAskTranslateThinking: THINKING_LEVELS.has(value.quickAskTranslateThinking as ThinkingLevel)
			? (value.quickAskTranslateThinking as ThinkingLevel)
			: "off",
		quickAskTranslateEnabled:
			typeof value.quickAskTranslateEnabled === "boolean" ? value.quickAskTranslateEnabled : true,
		quickAskTranslateTarget: TRANSLATE_TARGETS.has(value.quickAskTranslateTarget as QuickAskTranslateTarget)
			? (value.quickAskTranslateTarget as QuickAskTranslateTarget)
			: "auto",
		quickAskTranslateStyle: TRANSLATE_STYLES.has(value.quickAskTranslateStyle as QuickAskTranslateStyle)
			? (value.quickAskTranslateStyle as QuickAskTranslateStyle)
			: "natural",
		quickAskTranslatePrompt:
			typeof translatePrompt === "string" &&
			translatePrompt.trim() &&
			translatePrompt.length <= MAX_QUICK_ASK_PROMPT_LENGTH &&
			isValidQuickAskTranslatePrompt(translatePrompt)
				? translatePrompt
				: DEFAULT_QUICK_ASK_TRANSLATE_PROMPT,
		quickAskReferenceMenus: typeof value.quickAskReferenceMenus === "boolean" ? value.quickAskReferenceMenus : true,
		quickAskConversationScope: value.quickAskConversationScope === "full" ? "full" : "recent",
		quickAskFolderScope: value.quickAskFolderScope === "content" ? "content" : "listing",
	};
}
