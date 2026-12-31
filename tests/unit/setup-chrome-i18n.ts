import { createFakeI18n } from "./fake-i18n.js";
import { loadI18nDomain, loadI18nLocale } from "../../web/src/i18n/loader.js";

const fakeI18n = createFakeI18n();

const g = globalThis as unknown as Record<string, unknown>;
if (typeof g.chrome === "undefined") {
	g.chrome = { i18n: fakeI18n };
} else {
	const c = g.chrome as Record<string, unknown>;
	if (!c.i18n) c.i18n = fakeI18n;
}

// 单测里大量组件用同步渲染断言文案；预载中英全部内置词典，保证 LanguageProvider 首帧即可查词。
// 生产构建仍走 web/src/i18n.tsx 的动态 import() 按需加载，不受此测试预载影响。
await Promise.all([
	loadI18nLocale("zh"),
	loadI18nLocale("en"),
	...(["agent-bots", "canvas", "canvas-runtime", "desktop", "native-cli-session"] as const).flatMap((domain) => [
		loadI18nDomain(domain, "zh"),
		loadI18nDomain(domain, "en"),
	]),
]);
