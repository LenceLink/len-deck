import { useCallback, useEffect, useState } from "react";
import { useAppField } from "./app-globals";
import { apiFetch } from "./api-client";
import { appResourceCrossOrigin, appResourceUrl } from "./base-url";

export interface ThemeInfo {
	id: string;
	name: string;
	builtin: boolean;
	nameEn?: string;
	group?: "classic" | "builtin";
	scheme?: "dark" | "light";
}

const STORAGE_KEY = "pi-web-ui:theme";
const VARS_STORAGE_KEY = "pi-web-ui:theme-vars";
export const DEFAULT_THEME_ID = "catppuccin";
const LINK_ID = "theme-stylesheet";
let assetReload = 0;
const MAX_LINK_RETRIES = 3;
let linkRetries = 0;
// link 元素内簿记（与 themeHref 原始串同域，避免 URL 反射属性规范化差异）：
// href=最近写入的原始 href，loaded=已确认加载完成的 href，seq=代号（防旧回调/旧重试器误劫持）。
interface LinkState {
	href: string | null;
	loaded: string | null;
	seq: number;
}
const linkStates = new WeakMap<HTMLLinkElement, LinkState>();
let seq = 0;
export const THEME_CHANGE_EVENT = "pi-web-ui:theme-change";

export function loadTheme(): string | null {
	try {
		const saved = localStorage.getItem(STORAGE_KEY);
		if (saved === "none") return null;
		if (saved && saved !== "dark") return saved;
	} catch {}
	return DEFAULT_THEME_ID;
}

function saveTheme(id: string | null): void {
	try {
		if (id !== null) localStorage.setItem(STORAGE_KEY, id);
		else localStorage.setItem(STORAGE_KEY, "none");
	} catch {}
}
const BOOT_VAR_PROPS = [
	"--bg",
	"--bg-elev",
	"--bg-elev2",
	"--text",
	"--text-dim",
	"--topbar-bg",
	"--panel-bg",
	"--msgs-bg",
	"--card-bg",
	"--inputbox-bg",
	"--border",
	"--accent",
	"--brand-grad-a",
	"--brand-grad-b",
	"--sunken-bg",
] as const;

function clearBootThemeVars(): void {
	if (typeof document === "undefined") return;
	const win = window as unknown as { __piBootThemeVars?: boolean };
	if (!win.__piBootThemeVars) return;
	const s = document.documentElement.style;
	s.removeProperty("color-scheme");
	s.removeProperty("background-color");
	for (const prop of BOOT_VAR_PROPS) {
		s.removeProperty(prop);
	}
	win.__piBootThemeVars = false;
}

function inferColorSchemeFromBg(bg: string): "light" | "dark" | null {
	const m = bg.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
	if (!m) return null;
	const hex = m[1];
	const full =
		hex.length === 3
			? hex
					.split("")
					.map((c) => c + c)
					.join("")
			: hex;
	const r = parseInt(full.slice(0, 2), 16);
	const g = parseInt(full.slice(2, 4), 16);
	const b = parseInt(full.slice(4, 6), 16);
	// 相对亮度阈值：浅色背景走 light，避免未显式声明 color-scheme 的浅色主题回退到暗色代码高亮
	return (0.299 * r + 0.587 * g + 0.114 * b) / 255 >= 0.55 ? "light" : "dark";
}

function syncThemeBgCookie(bg: string | null): void {
	if (typeof document === "undefined") return;
	try {
		const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
		if (!bg) {
			document.cookie = `pi_theme_bg=; Path=/; SameSite=Lax; Max-Age=0${secure}`;
			return;
		}
		const trimmed = bg.trim();
		if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(trimmed)) return;
		document.cookie = `pi_theme_bg=${encodeURIComponent(trimmed)}; Path=/; SameSite=Lax; Max-Age=31536000${secure}`;
	} catch {}
}

function syncThemeMetaTags(colorScheme: string, bg: string): void {
	if (typeof document === "undefined") return;
	const resolvedScheme = colorScheme === "light" || colorScheme === "dark" ? colorScheme : inferColorSchemeFromBg(bg);
	if (resolvedScheme) {
		document.documentElement.dataset.colorScheme = resolvedScheme;
		document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", resolvedScheme);
	}
	if (bg) {
		// 同步所有 theme-color meta（含 prefers-color-scheme 双标签），确保系统深浅模式下均生效
		document.querySelectorAll('meta[name="theme-color"]').forEach((el) => {
			el.setAttribute("content", bg);
		});
	}
}

function cacheThemeVars(id: string): void {
	if (typeof document === "undefined" || typeof getComputedStyle !== "function") return;
	try {
		const cs = getComputedStyle(document.documentElement);
		const get = (prop: string) => cs.getPropertyValue(prop).trim();
		const colorScheme = cs.colorScheme || get("color-scheme");
		const bg = get("--bg");
		const payload = {
			id,
			colorScheme,
			bg,
			bgElev: get("--bg-elev"),
			bgElev2: get("--bg-elev2"),
			text: get("--text"),
			textDim: get("--text-dim"),
			topbarBg: get("--topbar-bg"),
			panelBg: get("--panel-bg"),
			msgsBg: get("--msgs-bg"),
			cardBg: get("--card-bg"),
			inputboxBg: get("--inputbox-bg"),
			border: get("--border"),
			accent: get("--accent"),
			brandGradA: get("--brand-grad-a"),
			brandGradB: get("--brand-grad-b"),
			sunkenBg: get("--sunken-bg"),
		};
		syncThemeMetaTags(colorScheme, bg);
		syncThemeBgCookie(bg);
		if (payload.bg || payload.text) {
			localStorage.setItem(VARS_STORAGE_KEY, JSON.stringify(payload));
		}
	} catch {}
}

// 应用幂等：目标 URL 不变就不动样式表 —— 断联/重连/StrictMode 重跑均不会触发重新拉取；
// 只有换主题、显式 reload（断活重连后补拉/重试）才换 href。
function themeHref(id: string): string {
	const suffix = assetReload > 0 ? `?v=${assetReload}` : "";
	return appResourceUrl(`/themes/${encodeURIComponent(id)}.css${suffix}`);
}

export function isThemeLoaded(): boolean {
	if (typeof document === "undefined") return false;
	const el = document.getElementById(LINK_ID) as HTMLLinkElement | null;
	const state = el ? linkStates.get(el) : undefined;
	return !!state && state.loaded !== null && state.loaded === state.href;
}

export function applyTheme(id: string | null, options: { reload?: boolean } = {}): void {
	if (options.reload) {
		assetReload++;
		linkRetries = 0;
	}
	if (typeof document !== "undefined") {
		if (id) {
			document.documentElement.dataset.theme = id;
		} else {
			delete document.documentElement.dataset.theme;
		}
	}
	if (!id) {
		clearBootThemeVars();
		syncThemeBgCookie(null);
		try {
			localStorage.removeItem(VARS_STORAGE_KEY);
		} catch {}
		document.getElementById(LINK_ID)?.remove();
		document.documentElement.dataset.colorScheme = "dark";
		linkRetries = 0;
		window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT));
		return;
	}
	let link = document.getElementById(LINK_ID) as HTMLLinkElement | null;
	if (!link) {
		link = document.createElement("link");
		link.id = LINK_ID;
		link.rel = "stylesheet";
		linkRetries = 0;
		document.head.appendChild(link);
	}
	const href = themeHref(id);
	const prevState = linkStates.get(link);
	if (prevState && prevState.href === href) return; // 已指向同一 URL：什么都不做（断联/重连/StrictMode 重跑零扰动）
	const el = link;
	// 确保主题样式表位于 <head> 末尾，优先级高于构建产物主样式表中的默认 :root 变量
	if (document.head.lastElementChild !== el) {
		document.head.appendChild(el);
	}
	// 仅在切换主题或显式重载时立即清掉首屏临时内联色板；首次启动时保留到新样式表 onload，避免中间帧闪黑
	if (prevState || options.reload) {
		clearBootThemeVars();
	}
	const mySeq = ++seq;
	const state: LinkState = { href, loaded: null, seq: mySeq };
	linkStates.set(el, state);
	const handleLoaded = () => {
		const latest = linkStates.get(el);
		if (!latest || latest.seq !== mySeq) return;
		latest.loaded = href;
		linkRetries = 0;
		clearBootThemeVars();
		cacheThemeVars(id);
		window.dispatchEvent(new CustomEvent(THEME_CHANGE_EVENT));
	};
	const handleError = () => {
		const latest = linkStates.get(el);
		if (!latest || latest.seq !== mySeq || latest.loaded === href) return;
		if (linkRetries >= MAX_LINK_RETRIES) return;
		const delay = 400 * 2 ** linkRetries++;
		window.setTimeout(() => {
			// 状态已被更新的 repoint（换主题/重试/reload）接管则作废，避免过期重试劫持 link
			const current = linkStates.get(el);
			if (!current || current.seq !== mySeq) return;
			assetReload++; // 新 URL：绕开失败中可能被毒化的缓存条目
			applyTheme(id);
		}, delay);
	};
	el.onload = handleLoaded;
	el.onerror = handleError;
	const crossOrigin = appResourceCrossOrigin(href);
	if (crossOrigin) el.crossOrigin = crossOrigin;
	else el.removeAttribute("crossorigin");
	el.href = href;
}

/** 应用主题并等待样式表就绪（带超时兜底），避免首屏先以暗色默认变量绘制再跳变 */
export function applyThemeAndWait(id: string | null, timeoutMs = 400): Promise<void> {
	applyTheme(id);
	if (!id || typeof document === "undefined" || isThemeLoaded()) {
		return Promise.resolve();
	}
	const el = document.getElementById(LINK_ID) as HTMLLinkElement | null;
	if (!el) return Promise.resolve();
	// 浏览器从 preload/内存缓存瞬间同步命中时，sheet 可能已可用
	if (el.sheet) return Promise.resolve();

	return new Promise<void>((resolve) => {
		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			el.removeEventListener("load", done);
			el.removeEventListener("error", done);
			resolve();
		};
		const timer = setTimeout(done, Math.max(0, timeoutMs));
		el.addEventListener("load", done, { once: true });
		el.addEventListener("error", done, { once: true });
	});
}

async function fetchThemes(): Promise<ThemeInfo[]> {
	try {
		const res = await apiFetch("/api/themes");
		if (!res.ok) return [];
		const data = (await res.json()) as { themes?: ThemeInfo[] };
		return Array.isArray(data.themes) ? data.themes : [];
	} catch {
		return [];
	}
}

export function useTheme() {
	const [themes, setThemes] = useState<ThemeInfo[]>([]);
	const [theme, setTheme] = useState<string | null>(() => loadTheme());
	const connected = useAppField("status") === "open";

	useEffect(() => {
		let cancelled = false;
		fetchThemes().then((list) => {
			if (!cancelled) setThemes(list);
		});
		return () => {
			cancelled = true;
		};
	}, [connected]);

	const reloadThemes = useCallback(() => {
		fetchThemes().then(setThemes);
	}, []);

	// 主题应用与连接状态解耦：断联时 applyTheme 幂等扫尾不动样式表（防漂移）；
	// 连接可用后仅当样式表此前未成功加载（首连失败/重试耗尽）才换新 URL 补拉。
	useEffect(() => {
		if (connected && !isThemeLoaded()) applyTheme(theme, { reload: true });
		else applyTheme(theme);
		saveTheme(theme);
	}, [theme, connected]);

	const switchTheme = (id: string | null) => setTheme(id);

	return { themes, theme, switchTheme, reloadThemes };
}

export function buildTermTheme(): Record<string, string> {
	const cs = getComputedStyle(document.documentElement);
	const v = (name: string, fallback: string) => {
		const val = cs.getPropertyValue(name).trim();
		return val || fallback;
	};
	return {
		background: v("--term-bg", "#0b0d12"),
		foreground: v("--term-fg", "#e6e8ef"),
		cursor: v("--term-cursor", "#8b5cf6"),
		cursorAccent: v("--term-cursor-accent", "#0b0d12"),
		selectionBackground: v("--term-selection", "rgba(139, 92, 246, 0.35)"),
		black: v("--term-black", "#1a1d26"),
		red: v("--term-red", "#f87171"),
		green: v("--term-green", "#34d399"),
		yellow: v("--term-yellow", "#fbbf24"),
		blue: v("--term-blue", "#60a5fa"),
		magenta: v("--term-magenta", "#c084fc"),
		cyan: v("--term-cyan", "#22d3ee"),
		white: v("--term-white", "#e6e8ef"),
		brightBlack: v("--term-bright-black", "#6b7284"),
		brightRed: v("--term-bright-red", "#f87171"),
		brightGreen: v("--term-bright-green", "#34d399"),
		brightYellow: v("--term-bright-yellow", "#fbbf24"),
		brightBlue: v("--term-bright-blue", "#60a5fa"),
		brightMagenta: v("--term-bright-magenta", "#c084fc"),
		brightCyan: v("--term-bright-cyan", "#22d3ee"),
		brightWhite: v("--term-bright-white", "#ffffff"),
	};
}
