import type { MessageKey } from "./catalog.js";
import { isZhLocale } from "../pick-locale.js";
import { currentUiLocale } from "../ui-locale.js";

/** 内置文案域；core 随首屏按当前语言加载，其余域由功能入口按需加载。 */
export type I18nDomain = "core" | "agent-bots" | "canvas" | "canvas-runtime" | "desktop" | "native-cli-session";

export type I18nBuiltinLocale = "zh" | "en";

type NonCoreDomain = Exclude<I18nDomain, "core">;
type Dictionary = Record<string, string>;

export interface LocalePack {
	code: string;
	nativeName: string;
	strings: Record<string, string>;
}

export interface LocalePackStatus {
	code: string;
	nativeName: string;
	installed: boolean;
	version: string | null;
}

const BUILTIN_LOCALES: readonly I18nBuiltinLocale[] = ["zh", "en"];

/** Replace source tokens once; interpolated user text is never parsed as another token or replacement pattern. */
export function interpolate(text: string, vars?: Record<string, string | number>): string {
	return vars
		? text.replace(/\{([^{}]+)\}/g, (token, key: string) => (Object.hasOwn(vars, key) ? String(vars[key]) : token))
		: text;
}

/* ------------------------------------------------------------------ */
/* 动态按需加载的词典缓存                                              */
/* ------------------------------------------------------------------ */

const dictionaries: Record<I18nDomain, Partial<Record<I18nBuiltinLocale, Dictionary>>> = {
	core: {},
	"agent-bots": {},
	canvas: {},
	"canvas-runtime": {},
	desktop: {},
	"native-cli-session": {},
};

const merged: Record<I18nBuiltinLocale, Dictionary> = {
	zh: Object.create(null) as Dictionary,
	en: Object.create(null) as Dictionary,
};

const pendingLoads = new Map<string, Promise<void>>();
const requestedDomains = new Set<NonCoreDomain>();

const CORE_LOADERS: Record<I18nBuiltinLocale, () => Promise<Dictionary>> = {
	zh: () => import("./messages/core/zh.json").then((mod) => mod.default as Dictionary),
	en: () => import("./messages/core/en.json").then((mod) => mod.default as Dictionary),
};

const DOMAIN_LOADERS: Record<NonCoreDomain, Record<I18nBuiltinLocale, () => Promise<Dictionary>>> = {
	"agent-bots": {
		zh: () => import("./messages/agent-bots/zh.json").then((mod) => mod.default as Dictionary),
		en: () => import("./messages/agent-bots/en.json").then((mod) => mod.default as Dictionary),
	},
	canvas: {
		zh: () => import("./messages/canvas/zh.json").then((mod) => mod.default as Dictionary),
		en: () => import("./messages/canvas/en.json").then((mod) => mod.default as Dictionary),
	},
	"canvas-runtime": {
		zh: () => import("./messages/canvas-runtime/zh.json").then((mod) => mod.default as Dictionary),
		en: () => import("./messages/canvas-runtime/en.json").then((mod) => mod.default as Dictionary),
	},
	desktop: {
		zh: () => import("./messages/desktop/zh.json").then((mod) => mod.default as Dictionary),
		en: () => import("./messages/desktop/en.json").then((mod) => mod.default as Dictionary),
	},
	"native-cli-session": {
		zh: () => import("./messages/native-cli-session/zh.json").then((mod) => mod.default as Dictionary),
		en: () => import("./messages/native-cli-session/en.json").then((mod) => mod.default as Dictionary),
	},
};

/** 非中文家族语言使用英文内置词典兜底，中文家族（含繁中）回落简体。 */
export function builtinLocaleFor(locale: string): I18nBuiltinLocale {
	return isZhLocale(locale) ? "zh" : "en";
}

function loaderFor(domain: I18nDomain, locale: I18nBuiltinLocale): () => Promise<Dictionary> {
	return domain === "core" ? CORE_LOADERS[locale] : DOMAIN_LOADERS[domain][locale];
}

/* ------------------------------------------------------------------ */
/* 版本订阅：语言切换或域加载完成后通知 Provider 重渲染               */
/* ------------------------------------------------------------------ */

let revision = 0;
const revisionListeners = new Set<() => void>();

export function getI18nRevision(): number {
	return revision;
}

export function subscribeI18nRevision(listener: () => void): () => void {
	revisionListeners.add(listener);
	return () => {
		revisionListeners.delete(listener);
	};
}

function bumpRevision(): void {
	revision++;
	for (const listener of [...revisionListeners]) {
		try {
			listener();
		} catch {
			// 单个订阅者异常不能阻断其他订阅者刷新
		}
	}
}

function loadDomainLocale(domain: I18nDomain, locale: I18nBuiltinLocale): Promise<void> {
	if (dictionaries[domain][locale]) return Promise.resolve();
	const cacheKey = `${domain}:${locale}`;
	const existing = pendingLoads.get(cacheKey);
	if (existing) return existing;
	const task = loaderFor(domain, locale)()
		.then((dict) => {
			dictionaries[domain][locale] = dict;
			const target = merged[locale];
			for (const [key, value] of Object.entries(dict)) target[key] = value;
			pendingLoads.delete(cacheKey);
			bumpRevision();
		})
		.catch((error: unknown) => {
			pendingLoads.delete(cacheKey);
			console.warn("[i18n] failed to load message chunk", domain, locale, error);
		});
	pendingLoads.set(cacheKey, task);
	return task;
}

/** 加载指定内置语言的核心词典（zh.json / en.json）。 */
export function loadI18nLocale(locale: string): Promise<void> {
	return loadDomainLocale("core", builtinLocaleFor(locale));
}

/** 加载指定非核心域的词典；同一语言重复请求复用缓存与进行中的 Promise。 */
export function loadI18nDomain(domain: NonCoreDomain, locale: string = currentUiLocale()): Promise<void> {
	requestedDomains.add(domain);
	return loadDomainLocale(domain, builtinLocaleFor(locale));
}

/** 加载当前语言的核心词典及已经请求过的非核心域（语言切换时补齐新语言）。 */
export function loadI18nForLocale(locale: string): Promise<void> {
	const builtin = builtinLocaleFor(locale);
	const tasks: Promise<void>[] = [loadDomainLocale("core", builtin)];
	for (const domain of requestedDomains) tasks.push(loadDomainLocale(domain, builtin));
	return Promise.all(tasks).then(() => {});
}

export function isI18nLocaleLoaded(locale: I18nBuiltinLocale): boolean {
	return Boolean(dictionaries.core[locale]);
}

export function isI18nDomainLoaded(domain: I18nDomain, locale: I18nBuiltinLocale): boolean {
	return Boolean(dictionaries[domain][locale]);
}

/** 仅供单测隔离动态加载状态：清空已加载词典、进行中任务与语言包注册表。 */
export function resetI18nRuntimeForTests(): void {
	for (const locale of BUILTIN_LOCALES) {
		const target = merged[locale];
		for (const key of Object.keys(target)) delete target[key];
	}
	for (const domain of Object.keys(dictionaries) as I18nDomain[]) {
		dictionaries[domain] = {};
	}
	pendingLoads.clear();
	requestedDomains.clear();
	for (const code of Object.keys(PACK_REGISTRY)) delete PACK_REGISTRY[code];
	bumpRevision();
}

/* ------------------------------------------------------------------ */
/* 语言包注册表（可下载语言包优先于内置词典）                          */
/* ------------------------------------------------------------------ */

const PACK_REGISTRY: Record<string, LocalePack> = {};

export function registerLocale(pack: LocalePack): boolean {
	if (!pack || typeof pack.code !== "string" || !pack.code) return false;
	if (pack.code === "zh" || pack.code === "en") return false;
	if (!pack.strings || typeof pack.strings !== "object") return false;
	PACK_REGISTRY[pack.code] = pack;
	return true;
}

export function unregisterLocale(code: string): void {
	delete PACK_REGISTRY[code];
}

export function hasRegisteredLocale(code: string): boolean {
	return Object.hasOwn(PACK_REGISTRY, code);
}

export function listRegisteredLocalePacks(): { code: string; nativeName: string }[] {
	return Object.values(PACK_REGISTRY).map((pack) => ({ code: pack.code, nativeName: pack.nativeName }));
}

/* ------------------------------------------------------------------ */
/* 同步查词与运行时翻译                                                */
/* ------------------------------------------------------------------ */

/** 按语言解析原始模板：语言包优先，缺失或非中文语言的假译文回落内置词典。 */
export function lookupI18nMessage(locale: string, key: string): string | undefined {
	const pack = PACK_REGISTRY[locale]?.strings;
	let raw = pack && Object.hasOwn(pack, key) ? pack[key] : undefined;
	const zhFamily = isZhLocale(locale);
	if (raw && !zhFamily && locale !== "ja" && /[\u4e00-\u9fff]/.test(raw)) raw = undefined;
	if (raw) return raw;
	const builtin = zhFamily ? merged.zh : merged.en;
	return Object.hasOwn(builtin, key) ? builtin[key] : undefined;
}

/** 供非组件模块使用的同步翻译；词典尚未加载时返回 key 本身，待按需加载完成后再刷新。 */
export function translateForLocale(locale: string, key: MessageKey, vars?: Record<string, string | number>): string {
	const raw = lookupI18nMessage(locale, key);
	return interpolate(raw ?? key, vars);
}

/** 判断某个 key 是否属于已知文案（已加载的内置词典或任一语言包）。 */
export function hasI18nKey(key: string): boolean {
	if (Object.hasOwn(merged.zh, key) || Object.hasOwn(merged.en, key)) return true;
	for (const pack of Object.values(PACK_REGISTRY)) {
		if (Object.hasOwn(pack.strings, key)) return true;
	}
	return false;
}
