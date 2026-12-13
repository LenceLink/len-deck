import type { UiThinkingLevelMap } from "../types";
import { type Translate } from "../i18n";

/** 自定义 thinking 预设在 localStorage 中的键名 */
export const CUSTOM_THINKING_PRESETS_KEY = "pi_web_ui_thinking_custom_presets";

export interface CustomThinkingPreset {
	id: string;
	name: string;
	thinkingFormat?: string;
	customExtraBody?: string;
	map: UiThinkingLevelMap;
}

function loadCustomThinkingPresets(): CustomThinkingPreset[] {
	if (typeof localStorage === "undefined") return [];
	try {
		const raw = localStorage.getItem(CUSTOM_THINKING_PRESETS_KEY);
		const parsed = raw ? JSON.parse(raw) : [];
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function saveCustomThinkingPresets(presets: CustomThinkingPreset[]): void {
	if (typeof localStorage === "undefined") return;
	try {
		localStorage.setItem(CUSTOM_THINKING_PRESETS_KEY, JSON.stringify(presets));
	} catch {}
}

/** 校验 provider `extraBody` 等必须是 JSON 对象（非数组、非标量）；空串视为合法 */
export function validateJsonString(str: string, t: Translate): { valid: boolean; error?: string } {
	if (!str.trim()) return { valid: true };
	try {
		const parsed = JSON.parse(str.trim());
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { valid: false, error: t("modelConfigJsonObjectError") };
		}
		return { valid: true };
	} catch (e) {
		return { valid: false, error: (e as Error).message };
	}
}

export const thinkingPresetStore = {
	load: loadCustomThinkingPresets,
	save: saveCustomThinkingPresets,
};
