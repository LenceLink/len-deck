import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./atomic-file.js";
import { pick, type ServerLang } from "./i18n.js";
import type { UiPluginSettingField, UiSelectOption } from "./protocol.js";
import { withFileRmwLockSync } from "./plugin-facilities.js";
import type { PluginSecrets } from "./plugin-facilities.js";
import { ID_RE } from "./plugin-runtime-types.js";

const SETTING_TYPES = new Set(["text", "password", "number", "boolean", "select", "secret"]);

const SETTING_OPTIONS_FROM = new Set(["models", "thinkingLevels"]);

export function parseSettingsSchema(raw: unknown): UiPluginSettingField[] {
	if (!Array.isArray(raw)) return [];
	const out: UiPluginSettingField[] = [];
	for (const f of raw) {
		if (!f || typeof f !== "object") continue;
		const o = f as Record<string, unknown>;
		const key = typeof o.key === "string" ? o.key.trim() : "";
		const optionsFrom =
			typeof o.optionsFrom === "string" && SETTING_OPTIONS_FROM.has(o.optionsFrom)
				? (o.optionsFrom as UiPluginSettingField["optionsFrom"])
				: undefined;
		const type = (typeof o.type === "string" && o.type ? o.type : optionsFrom ? "select" : "") as string;
		if (!key || !SETTING_TYPES.has(type) || out.some((x) => x.key === key)) continue;
		let options: UiPluginSettingField["options"];
		if (Array.isArray(o.options)) {
			const parsed: (string | UiSelectOption)[] = [];
			for (const opt of o.options) {
				if (typeof opt === "string") {
					parsed.push(opt);
				} else if (opt && typeof opt === "object" && typeof (opt as Record<string, unknown>).value === "string") {
					const val = (opt as Record<string, unknown>).value as string;
					const item: UiSelectOption = { value: val };
					if (typeof (opt as Record<string, unknown>).label === "string") {
						item.label = (opt as Record<string, unknown>).label as string;
					}
					if (typeof (opt as Record<string, unknown>).labelEn === "string") {
						item.labelEn = (opt as Record<string, unknown>).labelEn as string;
					}
					parsed.push(item);
				}
			}
			if (parsed.length > 0) options = parsed;
		}
		const field: UiPluginSettingField = {
			key,
			type: type as UiPluginSettingField["type"],
			label: typeof o.label === "string" && o.label ? o.label : key,
			...(typeof o.labelEn === "string" && o.labelEn ? { labelEn: o.labelEn } : {}),
			...(o.default !== undefined ? { default: o.default as string | number | boolean } : {}),
			...(typeof o.min === "number" ? { min: o.min } : {}),
			...(typeof o.max === "number" ? { max: o.max } : {}),
			...(options ? { options } : {}),
			...(type === "select" && optionsFrom ? { optionsFrom } : {}),
			...(typeof o.hint === "string" ? { hint: o.hint } : {}),
			...(typeof o.hintEn === "string" ? { hintEn: o.hintEn } : {}),
		};
		out.push(field);
		if (out.length >= 32) break;
	}
	return out;
}

export function secretSettingKey(key: string): string {
	return `setting:${key}`;
}

export function readSettingsOverlayFile(
	dataDir: string,
	pluginId: string,
): { raw: Record<string, unknown>; warnings: string[] } {
	const empty = { raw: {}, warnings: [] as string[] };
	if (!ID_RE.test(pluginId)) return empty;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(join(dataDir, "plugin-overrides", `${pluginId}.json`), "utf8"));
	} catch {
		return empty;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { raw: {}, warnings: [`settings override ignored: ${pluginId}.json must be an object`] };
	}
	const o = parsed as Record<string, unknown>;
	if (o.settings === undefined) return empty;
	if (!o.settings || typeof o.settings !== "object" || Array.isArray(o.settings)) {
		return { raw: {}, warnings: [`settings override ignored: ${pluginId}.json settings must be an object`] };
	}
	return { raw: o.settings as Record<string, unknown>, warnings: [] };
}

export function cleanOverlaySettings(
	schema: UiPluginSettingField[],
	raw: Record<string, unknown>,
	lang: ServerLang,
): { values: Record<string, unknown>; warnings: string[] } {
	const values: Record<string, unknown> = {};
	const warnings: string[] = [];
	const byKey = new Map(schema.map((f) => [f.key, f]));
	for (const [k, v] of Object.entries(raw)) {
		const f = byKey.get(k);
		if (!f) {
			warnings.push(`settings override ignored: unknown key "${k.slice(0, 64)}"`);
			continue;
		}
		if (f.type === "secret") {
			warnings.push(`settings override ignored: secret "${k.slice(0, 64)}" never comes from overlay`);
			continue;
		}
		const r = cleanNonSecretSettingsField(f, v, lang);
		if (r.error) {
			warnings.push(`settings override ignored: "${k.slice(0, 64)}": ${r.error}`);
			continue;
		}
		values[k] = r.value;
	}
	return { values, warnings };
}

export function resolveSettingsValues(
	schema: UiPluginSettingField[],
	stored: Record<string, unknown>,
	overlay: Record<string, unknown>,
	secrets?: { has?: (k: string) => boolean; get?: (k: string) => string | undefined },
): { values: Record<string, unknown>; sources: Record<string, "default" | "override" | "stored"> } {
	const values: Record<string, unknown> = {};
	const sources: Record<string, "default" | "override" | "stored"> = {};
	for (const f of schema) {
		if (f.type === "secret") {
			if (secrets?.get) {
				const got = secrets.get(secretSettingKey(f.key));
				values[f.key] = got ?? f.default ?? "";
				sources[f.key] = got !== undefined ? "stored" : "default";
			} else if (secrets?.has) {
				const has = secrets.has(secretSettingKey(f.key));
				values[f.key] = has;
				sources[f.key] = has ? "stored" : "default";
			} else {
				values[f.key] = false;
				sources[f.key] = "default";
			}
			continue;
		}
		const s = stored[f.key];
		if (s !== undefined && s !== null) {
			values[f.key] = s;
			sources[f.key] = "stored";
		} else if (f.key in overlay) {
			values[f.key] = overlay[f.key];
			sources[f.key] = "override";
		} else {
			values[f.key] = f.default;
			sources[f.key] = "default";
		}
	}
	return { values, sources };
}

export function readManifestVersion(manifestPath: string): string {
	try {
		const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown };
		return typeof raw.version === "string" ? raw.version.trim() : "";
	} catch {
		return "";
	}
}

export function readStoredSettings(stateDir: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(readFileSync(join(stateDir, "storage.json"), "utf8")) as Record<string, unknown>;
		if (parsed && typeof parsed === "object" && parsed.settings && typeof parsed.settings === "object") {
			return parsed.settings as Record<string, unknown>;
		}
	} catch {
		return {};
	}
	return {};
}

export function runtimeSettingsValues(
	stateDir: string,
	schema: UiPluginSettingField[],
	secrets: Pick<PluginSecrets, "get">,
	overlay: Record<string, unknown> = {},
): Record<string, unknown> {
	return resolveSettingsValues(schema, readStoredSettings(stateDir), overlay, { get: (k) => secrets.get(k) }).values;
}

export function cleanNonSecretSettingsField(
	f: UiPluginSettingField,
	v: unknown,
	lang: ServerLang,
): { error?: string; value?: unknown } {
	if (f.type === "number") {
		const n = v === undefined ? Number(f.default ?? 0) : Number(v);
		if (!Number.isFinite(n) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) {
			return {
				error: pick(lang, `${f.label} 超出范围`, `${f.label} out of range`, "plugins.settings.out.of.range", {
					"f.label": f.label,
				}),
			};
		}
		return { value: n };
	}
	if (f.type === "boolean") {
		return { value: v === undefined ? Boolean(f.default) : Boolean(v) };
	}
	if (f.type === "select") {
		const s = v === undefined ? "" : String(v);
		if (f.optionsFrom) {
			if (s.length > 200) {
				return {
					error: pick(lang, `${f.label} 过长`, `${f.label} too long`, "plugins.settings.too.long", {
						"f.label": f.label,
					}),
				};
			}
			return { value: v === undefined ? (f.default ?? "") : s };
		}
		const hasOptions = Array.isArray(f.options);
		const allowedValues = f.options?.map((opt) => (typeof opt === "string" ? opt : opt.value));
		if (v !== undefined && (!hasOptions || !allowedValues?.includes(s)))
			return {
				error: pick(lang, `${f.label} 值非法`, `Invalid value for ${f.label}`, "plugins.settings.invalid.value", {
					"f.label": f.label,
				}),
			};
		return { value: v === undefined ? f.default : s };
	}
	return { value: v === undefined ? (f.default ?? "") : String(v) };
}

export function saveSettingsValues(
	stateDir: string,
	schema: UiPluginSettingField[],
	values: Record<string, unknown> | undefined,
	lang?: () => ServerLang,
	secrets?: PluginSecrets,
): { error?: string; clean: Record<string, unknown>; commit?: Promise<void> } {
	const l = lang?.() ?? "en";
	const clean: Record<string, unknown> = {};
	const secretUpdates: Record<string, string> = {};
	try {
		for (const f of schema) {
			const v = values?.[f.key];
			if (f.type !== "secret") {
				const r = cleanNonSecretSettingsField(f, v, l);
				if (r.error) return { error: r.error, clean };
				clean[f.key] = r.value;
			} else if (f.type === "secret") {
				if (v === undefined || v === "") {
					clean[f.key] = secrets?.get(secretSettingKey(f.key)) ?? f.default ?? "";
				} else {
					const s = String(v);
					if (s.length > 4096) {
						return {
							error: pick(l, `${f.label} 过长`, `${f.label} too long`, "plugins.settings.too.long", {
								"f.label": f.label,
							}),
							clean,
						};
					}
					secretUpdates[secretSettingKey(f.key)] = s;
					clean[f.key] = s;
				}
			} else {
				clean[f.key] = v === undefined ? (f.default ?? "") : String(v);
			}
		}
		const secretKeys = new Set(schema.filter((f) => f.type === "secret").map((f) => f.key));
		const persist: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(clean)) if (!secretKeys.has(k)) persist[k] = v;
		const file = join(stateDir, "storage.json");
		let commit: Promise<void> | undefined;
		// 同步占用检查保留旧契约（并发保存立刻报 busy，不提前通知成功）；落盘本身排队不阻塞。
		withFileRmwLockSync(file, () => {
			if (secrets) commit = secrets.commitSettings(persist, secretUpdates);
			else {
				let existing: Record<string, unknown> = {};
				try {
					const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid plugin storage");
					existing = parsed as Record<string, unknown>;
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
				}
				commit = writeJsonAtomic(file, { ...existing, settings: persist }, 0);
			}
		});
		return { clean, commit: commit ?? Promise.resolve() };
	} catch (err) {
		console.error(`[plugins] settings persist failed (${stateDir}):`, err);
		return { error: (err as Error).message, clean };
	}
}
