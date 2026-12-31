import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LanguageProvider,
	ensureInitialLocaleLoaded,
	isI18nDomainLoaded,
	isI18nLocaleLoaded,
	loadI18nDomain,
	loadI18nLocale,
	registerLocale,
	resetI18nRuntimeForTests,
	translateForLocale,
	useT,
} from "../../web/src/i18n.js";
import { en, zh } from "../../web/src/i18n/catalog.js";

const key = "canvas.aiBar.cancel";
const domains = ["agent-bots", "canvas", "canvas-runtime", "desktop", "native-cli-session"] as const;

beforeEach(() => {
	resetI18nRuntimeForTests();
});

afterEach(() => {
	resetI18nRuntimeForTests();
	vi.unstubAllGlobals();
});

async function loadBuiltinZhEn() {
	await Promise.all([
		loadI18nLocale("zh"),
		loadI18nLocale("en"),
		...domains.flatMap((domain) => [loadI18nDomain(domain, "zh"), loadI18nDomain(domain, "en")]),
	]);
}

function translated(locale: string) {
	vi.stubGlobal("localStorage", { getItem: () => locale });
	vi.stubGlobal("navigator", { languages: [locale] });
	function Probe() {
		return createElement("span", null, useT()(key));
	}
	return renderToStaticMarkup(createElement(LanguageProvider, null, createElement(Probe)));
}

function install(code: string, strings: Record<string, string>) {
	expect(registerLocale({ code, nativeName: code, strings })).toBe(true);
}

describe("module i18n runtime", () => {
	it.each([false, true])(
		"preserves token-like user text and dollar patterns during interpolation (provider=%s)",
		async (provider) => {
			await loadI18nLocale("en");
			await loadI18nDomain("canvas", "en");
			vi.stubGlobal("localStorage", { getItem: () => "en" });
			function Probe() {
				return createElement(
					"span",
					null,
					useT()("canvas.toolbar.projectOption", { name: "Run {count} / price $&", count: 3 }),
				);
			}
			const probe = createElement(Probe);
			const html = renderToStaticMarkup(provider ? createElement(LanguageProvider, null, probe) : probe);
			expect(html).toBe("<span>Run {count} / price $&amp; (3 teammates)</span>");
		},
	);

	it("按需加载：初始不加载词典，core 与域分别加载后才可翻译", async () => {
		expect(isI18nLocaleLoaded("en")).toBe(false);
		expect(translateForLocale("en", key)).toBe(key);

		await loadI18nLocale("en");
		expect(isI18nLocaleLoaded("en")).toBe(true);
		expect(isI18nLocaleLoaded("zh")).toBe(false);
		expect(isI18nDomainLoaded("canvas", "en")).toBe(false);
		expect(translateForLocale("en", key)).toBe(key);

		await loadI18nDomain("canvas", "en");
		expect(isI18nDomainLoaded("canvas", "en")).toBe(true);
		expect(translateForLocale("en", key)).toBe(en[key]);
		expect(translateForLocale("zh", key)).toBe(key);

		await loadI18nDomain("canvas", "zh");
		expect(translateForLocale("zh", key)).toBe(zh[key]);
	});

	it("ensureInitialLocaleLoaded 只加载当前语言的 core 词典", async () => {
		vi.stubGlobal("localStorage", { getItem: () => "en" });
		vi.stubGlobal("navigator", { languages: ["en-US"] });
		await ensureInitialLocaleLoaded();
		expect(isI18nLocaleLoaded("en")).toBe(true);
		expect(isI18nLocaleLoaded("zh")).toBe(false);
		expect(isI18nDomainLoaded("canvas", "en")).toBe(false);
		expect(translateForLocale("en", "save")).toBe(en.save);
	});

	it("ensureInitialLocaleLoaded 对中文 locale 只加载 zh core", async () => {
		vi.stubGlobal("localStorage", { getItem: () => "zh" });
		vi.stubGlobal("navigator", { languages: ["zh-CN"] });
		await ensureInitialLocaleLoaded();
		expect(isI18nLocaleLoaded("zh")).toBe(true);
		expect(isI18nLocaleLoaded("en")).toBe(false);
		expect(translateForLocale("zh", "save")).toBe(zh.save);
	});

	it("useT 在 provider 外仍提供合并后英文 core/Canvas 文案", async () => {
		await loadI18nLocale("en");
		await loadI18nDomain("canvas", "en");
		function Probe() {
			const t = useT();
			return createElement("span", null, `${t("save")} / ${t(key)}`);
		}
		expect(renderToStaticMarkup(createElement(Probe))).toContain(`${en.save} / ${en[key]}`);
	});

	it("内置 zh/en 同步可用，额外语言的下载包仍优先于合并的内置源", async () => {
		await loadBuiltinZhEn();
		expect(translated("zh")).toContain(zh[key]);
		expect(translated("en")).toContain(en[key]);
		install("de", { [key]: "Abbrechen" });
		expect(translated("de")).toContain("Abbrechen");
	});

	it("缺模块 key 的已安装语言包仍回退 en，繁中回退 zh", async () => {
		await loadBuiltinZhEn();
		install("de", {});
		install("zh-TW", {});
		expect(translated("de")).toContain(en[key]);
		expect(translated("zh-TW")).toContain(zh[key]);
	});

	it("额外语言的汉字假译文仍被过滤，日语及繁中允许汉字", async () => {
		await loadBuiltinZhEn();
		install("de", { [key]: "假译文" });
		install("ja", { [key]: "取消" });
		install("zh-TW", { [key]: "取消測試" });
		expect(translated("de")).toContain(en[key]);
		expect(translated("ja")).toContain("取消");
		expect(translated("zh-TW")).toContain("取消測試");
	});
});
