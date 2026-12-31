import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type ReactNode,
} from "react";
import { appUrl } from "./base-url";
import { withToken } from "./auth-token";
import { isZhLocale, pickLocale } from "./pick-locale.js";
import { announceUiLocale, initializeUiLocale, readLocaleCookie, writeLocaleCookie } from "./ui-locale.js";
import type { MessageKey } from "./i18n/catalog.js";
import {
	getI18nRevision,
	hasI18nKey,
	hasRegisteredLocale,
	interpolate,
	isI18nDomainLoaded,
	isI18nLocaleLoaded,
	listRegisteredLocalePacks,
	loadI18nDomain,
	loadI18nForLocale,
	loadI18nLocale,
	lookupI18nMessage,
	registerLocale,
	resetI18nRuntimeForTests,
	subscribeI18nRevision,
	translateForLocale,
	unregisterLocale,
	type I18nBuiltinLocale,
	type I18nDomain,
	type LocalePack,
	type LocalePackStatus,
} from "./i18n/loader.js";

export {
	hasI18nKey,
	interpolate,
	isI18nDomainLoaded,
	isI18nLocaleLoaded,
	isZhLocale,
	loadI18nDomain,
	loadI18nLocale,
	registerLocale,
	resetI18nRuntimeForTests,
	translateForLocale,
	unregisterLocale,
	type I18nBuiltinLocale,
	type I18nDomain,
	type LocalePack,
	type LocalePackStatus,
};
export type { MessageKey };

export type Locale = string;

const STORAGE_KEY = "pi-web-ui:lang";

/* ------------------------------------------------------------------ */
/* context + hook                                                      */
/* ------------------------------------------------------------------ */

export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/* ------------------------------------------------------------------ */
/* language packs — downloadable, never bundled                          */
/* ------------------------------------------------------------------ */

// Locale self-names are shown exactly as each language writes them, in every UI language (data).
export const CORE_LOCALES: { code: string; nativeName: string }[] = [
	{ code: "zh", nativeName: "简体中文" },
	{ code: "en", nativeName: "English" },
];

/** Same convention as the locale picker: the short label is the locale's own name, not translated. */
export function localeShort(code: string): string {
	if (code === "zh") return "中文";
	if (code === "zh-TW") return "台繁";
	if (code === "zh-HK") return "港繁";
	if (code === "zh-Hant") return "繁中";
	return code.toUpperCase();
}

function htmlLang(code: string): string {
	if (code === "zh") return "zh-CN";
	if (code === "pt") return "pt-BR";
	return code;
}

async function fetchPackJson<T>(url: string): Promise<T> {
	const res = await fetch(withToken(appUrl(url)));
	if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
	return (await res.json()) as T;
}

interface I18nContextValue {
	locale: Locale;
	setLocale: (locale: Locale) => void;
	t: Translate;
	packs: { code: string; nativeName: string }[];
	reloadPacks: () => Promise<string | null>;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function savedLocale(): string | null {
	// cookie 优先：主界面每次切语言都会同时写 localStorage 与 cookie，因此两者不一致只可能是
	// 「用户刚在口令页选过语言」（登录页写不了 localStorage，见 issue #955）—— 那次选择更新，应当赢。
	const fromCookie = readLocaleCookie();
	if (fromCookie && fromCookie.trim()) return fromCookie;
	try {
		return localStorage.getItem(STORAGE_KEY);
	} catch {
		return null;
	}
}

function loadLocale(): Locale {
	return initializeUiLocale(savedLocale(), typeof navigator !== "undefined" ? navigator.languages : []);
}

/** 首屏渲染前仅加载当前语言对应的核心词典，避免同时打包/加载 zh 与 en 两份全量文案。 */
export async function ensureInitialLocaleLoaded(): Promise<void> {
	await loadI18nForLocale(loadLocale());
}

/** 非核心域懒加载入口组件调用：打开功能时按当前语言加载对应域，并在加载完成后触发重渲染。 */
export function useI18nDomain(domain: Exclude<I18nDomain, "core">, enabled = true): void {
	const locale = useLocale();
	useEffect(() => {
		if (!enabled) return;
		void loadI18nDomain(domain, locale);
	}, [domain, locale, enabled]);
}

export function LanguageProvider({ children }: { children: ReactNode }) {
	const [locale, setLocaleState] = useState<Locale>(loadLocale);
	const [packsTick, setPacksTick] = useState(0);
	const revision = useSyncExternalStore(subscribeI18nRevision, getI18nRevision, getI18nRevision);
	const localeRef = useRef(locale);
	const bootGenerationRef = useRef(0);
	const switchSeqRef = useRef(0);
	localeRef.current = locale;

	const setLocale = useCallback((l: Locale) => {
		const seq = ++switchSeqRef.current;
		const apply = () => {
			if (seq !== switchSeqRef.current) return;
			localeRef.current = l;
			setLocaleState(l);
			try {
				localStorage.setItem(STORAGE_KEY, l);
			} catch {}
			// 同步写 cookie：退出/口令失效后重新打开时，服务端渲染的口令页也是这个语言
			writeLocaleCookie(l);
			announceUiLocale(l);
		};
		const builtin = isZhLocale(l) ? "zh" : "en";
		if (isI18nLocaleLoaded(builtin)) {
			apply();
			void loadI18nForLocale(l);
			return;
		}
		void loadI18nForLocale(l).then(apply);
	}, []);

	const reloadPacks = useCallback(async (): Promise<string | null> => {
		let list: LocalePackStatus[];
		let serverDefault: string | null = null;
		try {
			const data = await fetchPackJson<{ packs: LocalePackStatus[]; defaultLocale?: string | null }>("/api/locales");
			list = data.packs ?? [];
			serverDefault = data.defaultLocale ?? null;
		} catch {
			return null;
		}
		await Promise.all(
			list
				.filter((p) => p.installed)
				.map(async (p) => {
					try {
						const pack = await fetchPackJson<LocalePack>(`/api/locales/${p.code}`);
						registerLocale({
							code: pack.code || p.code,
							nativeName: pack.nativeName || p.nativeName,
							strings: pack.strings,
						});
						return true;
					} catch {
						return false;
					}
				}),
		);
		setPacksTick((n) => n + 1);
		return serverDefault;
	}, []);

	useEffect(() => {
		const generation = ++bootGenerationRef.current;
		let active = true;
		void reloadPacks().then(async (serverDefault) => {
			if (!active || generation !== bootGenerationRef.current) return;
			if (!savedLocale()?.trim()) {
				const chosen = pickLocale(null, typeof navigator !== "undefined" ? navigator.languages : [], serverDefault);
				if (chosen !== localeRef.current) {
					await loadI18nForLocale(chosen);
					if (!active || generation !== bootGenerationRef.current) return;
					localeRef.current = chosen;
					setLocaleState(chosen);
					announceUiLocale(chosen);
				}
			}
			const cur = localeRef.current;
			if (cur !== "zh" && cur !== "en" && !hasRegisteredLocale(cur)) {
				const fallback = pickLocale(null, typeof navigator !== "undefined" ? navigator.languages : [], serverDefault, [
					"zh",
					"en",
				]);
				await loadI18nForLocale(fallback);
				if (!active || generation !== bootGenerationRef.current) return;
				localeRef.current = fallback;
				setLocaleState(fallback);
				announceUiLocale(fallback);
			}
		});
		return () => {
			active = false;
		};
	}, [reloadPacks]);

	// 初始挂载、语言切换与语言包回退后，补齐当前语言的核心词典和已请求过的非核心域
	useEffect(() => {
		void loadI18nForLocale(locale);
	}, [locale]);

	const packs = useMemo(() => {
		void packsTick;
		return [...CORE_LOCALES, ...listRegisteredLocalePacks()];
	}, [packsTick]);

	const t = useCallback<Translate>(
		(key, vars) => {
			void revision;
			const raw = lookupI18nMessage(locale, key);
			return interpolate(raw ?? key, vars);
		},
		[locale, packsTick, revision],
	);

	useEffect(() => {
		document.documentElement.lang = htmlLang(locale);
	}, [locale]);

	const value = useMemo(
		() => ({ locale, setLocale, t, packs, reloadPacks }),
		[locale, setLocale, t, packs, reloadPacks],
	);

	return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

const fallbackI18nValue: I18nContextValue = {
	locale: "en",
	setLocale: () => {},
	t: (key, vars) => {
		const raw = lookupI18nMessage("en", key) ?? lookupI18nMessage("zh", key) ?? key;
		return interpolate(raw, vars);
	},
	packs: [],
	reloadPacks: async () => null,
};

export function useI18n(): I18nContextValue {
	const ctx = useContext(I18nContext);
	if (!ctx) {
		return fallbackI18nValue;
	}
	return ctx;
}

export function useT(): Translate {
	return useI18n().t;
}

export function useLocale(): string {
	return useI18n().locale;
}
