/// <reference lib="dom" />

import { useSyncExternalStore } from "react";
import { apiFetch } from "./api-client";

const FAVICON_SETTINGS_KEY = "pi-web-ui:favicon-settings";

export interface FaviconPresetColor {
	id: string;
	hex: string;
	nameKey: string;
}

export const PRESET_FAVICON_COLORS: readonly FaviconPresetColor[] = [
	{ id: "violet", hex: "#8b5cf6", nameKey: "colorViolet" },
	{ id: "blue", hex: "#3b82f6", nameKey: "colorBlue" },
	{ id: "cyan", hex: "#06b6d4", nameKey: "colorCyan" },
	{ id: "emerald", hex: "#10b981", nameKey: "colorEmerald" },
	{ id: "amber", hex: "#f59e0b", nameKey: "colorAmber" },
	{ id: "rose", hex: "#ef4444", nameKey: "colorRose" },
	{ id: "pink", hex: "#ec4899", nameKey: "colorPink" },
	{ id: "indigo", hex: "#6366f1", nameKey: "colorIndigo" },
	{ id: "slate", hex: "#64748b", nameKey: "colorSlate" },
] as const;

export const DEFAULT_FAVICON_COLOR = "#3178f6";

export interface FaviconSettings {
	color: string;
	customHex?: string;
	instanceName?: string;
}

export const DEFAULT_FAVICON_SETTINGS: FaviconSettings = {
	color: "default",
	customHex: "",
	instanceName: "",
};

export function sanitizeHexColor(raw: string | undefined): string | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	const match = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed);
	if (!match) return null;
	const hex = match[1];
	if (hex.length === 3) {
		return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`.toLowerCase();
	}
	return `#${hex.toLowerCase()}`;
}

export function normalizeFaviconSettings(raw: unknown): FaviconSettings {
	if (!raw || typeof raw !== "object") return { ...DEFAULT_FAVICON_SETTINGS };
	const o = raw as Record<string, unknown>;
	const color = typeof o.color === "string" && o.color.trim() ? o.color.trim() : DEFAULT_FAVICON_SETTINGS.color;
	const customHex = typeof o.customHex === "string" ? o.customHex.trim() : "";
	const instanceName = typeof o.instanceName === "string" ? o.instanceName.trim() : "";

	return {
		color,
		customHex,
		instanceName,
	};
}

export function hashStringToColor(str: string, palette: readonly FaviconPresetColor[] = PRESET_FAVICON_COLORS): string {
	if (!str || palette.length === 0) return DEFAULT_FAVICON_COLOR;
	let hash = 0;
	for (let i = 0; i < str.length; i++) {
		hash = (hash << 5) - hash + str.charCodeAt(i);
		hash |= 0;
	}
	const index = Math.abs(hash) % palette.length;
	return palette[index].hex;
}

export function isLightColor(hex: string): boolean {
	const sanitized = hex.replace("#", "").trim();
	if (sanitized.length !== 3 && sanitized.length !== 6) return false;
	let r = 0,
		g = 0,
		b = 0;
	if (sanitized.length === 3) {
		r = parseInt(sanitized[0] + sanitized[0], 16);
		g = parseInt(sanitized[1] + sanitized[1], 16);
		b = parseInt(sanitized[2] + sanitized[2], 16);
	} else {
		r = parseInt(sanitized.slice(0, 2), 16);
		g = parseInt(sanitized.slice(2, 4), 16);
		b = parseInt(sanitized.slice(4, 6), 16);
	}
	if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
	const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
	return luma > 180;
}

/** 品牌字形（Len）的矢量线段，坐标系 viewBox 0 0 64 64；SVG 与 canvas 两条渲染路径共用这一份几何 */
export const BRAND_GLYPH_PATHS: readonly string[] = [
	"M 13.0 22.0 L 13.0 38.8 C 13.0 40.7 14.3 42.0 16.2 42.0 L 21.3 42.0",
	"M 26.6 35.0 L 37.3 35.0 C 37.4 31.2 35.1 28.6 31.9 28.6 C 28.6 28.6 26.4 31.3 26.4 35.2 C 26.4 39.3 29.0 42.0 32.5 42.0 C 34.5 42.0 36.1 41.2 37.0 40.1",
	"M 43.2 29.3 L 43.2 42.0",
	"M 43.2 33.4 C 43.4 30.2 45.4 28.6 47.9 28.6 C 50.4 28.6 51.9 30.4 51.9 33.5 L 51.9 42.0",
];

/** 默认渐变的三段色标（百分比 + 颜色，与 favicon.svg 一致） */
const DEFAULT_GRADIENT_STOPS: ReadonlyArray<readonly [number, string]> = [
	[0, "#53a4ff"],
	[55, "#3178f6"],
	[100, "#1f54d8"],
];

/** 生成与 web/public/favicon.svg 同源的 Len 矢量 favicon；默认色沿用清透蓝渐变，自定义色用纯色底 */
export function generateFaviconSvg(bgFill: string): string {
	const symbolStroke = isLightColor(bgFill) ? "#1e1e2e" : "#ffffff";
	const useDefaultGradient = bgFill.trim().toLowerCase() === DEFAULT_FAVICON_COLOR;
	const gradientStops = DEFAULT_GRADIENT_STOPS.map(
		([offset, stop]) => `<stop offset="${offset}%" stop-color="${stop}"/>`,
	).join("");
	const bgPart = useDefaultGradient
		? `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">${gradientStops}</linearGradient><radialGradient id="glow" cx="30%" cy="15%" r="75%"><stop offset="0%" stop-color="#ffffff" stop-opacity="0.18"/><stop offset="100%" stop-color="#ffffff" stop-opacity="0"/></radialGradient></defs><rect width="64" height="64" rx="15" fill="url(#bg)"/><rect width="64" height="64" rx="15" fill="url(#glow)"/>`
		: `<rect width="64" height="64" rx="15" fill="${bgFill}"/>`;
	const glyphs = BRAND_GLYPH_PATHS.map((d) => `<path d="${d}"/>`).join("");
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${bgPart}<g fill="none" stroke="${symbolStroke}" stroke-width="4.0" stroke-linecap="round" stroke-linejoin="round">${glyphs}</g></svg>`;
}

interface ServerConfig {
	faviconColor?: string;
	instanceName?: string;
}

let serverConfig: ServerConfig = {};

export function setServerFaviconConfig(cfg: ServerConfig): void {
	serverConfig = { ...serverConfig, ...cfg };
	applyFavicon();
	for (const l of listeners) l();
}

export function getServerFaviconConfig(): ServerConfig {
	return serverConfig;
}

export async function syncServerFaviconConfig(): Promise<void> {
	if (typeof window === "undefined" || typeof fetch === "undefined") return;
	try {
		const res = await apiFetch("/api/health");
		if (!res.ok) return;
		const data = (await res.json()) as { instanceName?: string; faviconColor?: string };
		if (data && (data.instanceName || data.faviconColor)) {
			setServerFaviconConfig({
				instanceName: data.instanceName,
				faviconColor: data.faviconColor,
			});
		}
	} catch {}
}

export function resolveFaviconColor(
	settings: FaviconSettings,
	host: string = typeof window !== "undefined" ? window.location.host : "",
	serverColor: string | undefined = serverConfig.faviconColor,
): string {
	if (settings.color === "custom" && settings.customHex) {
		const valid = sanitizeHexColor(settings.customHex);
		if (valid) return valid;
	}

	if (settings.color === "auto") {
		return hashStringToColor(host || "localhost");
	}

	const preset = PRESET_FAVICON_COLORS.find((p) => p.id === settings.color);
	if (preset) {
		return preset.hex;
	}

	const directHex = sanitizeHexColor(settings.color);
	if (directHex) {
		return directHex;
	}

	if (settings.color === "default" && serverColor) {
		const serverPreset = PRESET_FAVICON_COLORS.find((p) => p.id === serverColor.toLowerCase());
		if (serverPreset) return serverPreset.hex;
		const serverHex = sanitizeHexColor(serverColor);
		if (serverHex) return serverHex;
	}

	return DEFAULT_FAVICON_COLOR;
}

export function resolveInstanceName(
	settings: FaviconSettings,
	serverName: string | undefined = serverConfig.instanceName,
): string {
	if (settings.instanceName && settings.instanceName.trim()) {
		return settings.instanceName.trim();
	}
	if (serverName && serverName.trim()) {
		return serverName.trim();
	}
	return "";
}

/** 圆角矩形路径：不用 ctx.roundRect（Safari 15 之前没有），统一手绘保证各浏览器一致 */
function roundedRectPath(ctx: CanvasRenderingContext2D, w: number, h: number, r: number): void {
	ctx.beginPath();
	ctx.moveTo(r, 0);
	ctx.lineTo(w - r, 0);
	ctx.arcTo(w, 0, w, r, r);
	ctx.lineTo(w, h - r);
	ctx.arcTo(w, h, w - r, h, r);
	ctx.lineTo(r, h);
	ctx.arcTo(0, h, 0, h - r, r);
	ctx.lineTo(0, r);
	ctx.arcTo(0, 0, r, 0, r);
	ctx.closePath();
}

/**
 * 把品牌图标画成 size×size 的 PNG data URI。
 *
 * 为什么要位图：Chrome 会把 SVG favicon 光栅化成约 16px 的位图缓存，HiDPI 屏放大后明显发糊；
 * 直接给出 64px 位图，浏览器按需缩小反而清晰。
 * 环境不支持 canvas / Path2D 时返回 null，由调用方回退到 SVG。
 */
export function renderFaviconPngDataUrl(color: string, size: number): string | null {
	if (typeof document === "undefined" || typeof Path2D === "undefined") return null;
	try {
		const canvas = document.createElement("canvas");
		canvas.width = size;
		canvas.height = size;
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;

		// 统一按 64 坐标系绘制，再整体缩放到目标尺寸
		const scale = size / 64;
		ctx.scale(scale, scale);

		const useDefaultGradient = color.trim().toLowerCase() === DEFAULT_FAVICON_COLOR;
		roundedRectPath(ctx, 64, 64, 15);
		if (useDefaultGradient) {
			const grad = ctx.createLinearGradient(0, 0, 64, 64);
			for (const [offset, stop] of DEFAULT_GRADIENT_STOPS) grad.addColorStop(offset / 100, stop);
			ctx.fillStyle = grad;
		} else {
			ctx.fillStyle = color;
		}
		ctx.fill();

		// 左上柔光：对应 SVG 里的 radialGradient（cx 30% cy 15% r 75%）
		if (useDefaultGradient) {
			const glow = ctx.createRadialGradient(19.2, 9.6, 0, 19.2, 9.6, 48);
			glow.addColorStop(0, "rgba(255,255,255,0.18)");
			glow.addColorStop(1, "rgba(255,255,255,0)");
			ctx.fillStyle = glow;
			ctx.fill();
		}

		ctx.strokeStyle = isLightColor(color) ? "#1e1e2e" : "#ffffff";
		ctx.lineWidth = 4;
		ctx.lineCap = "round";
		ctx.lineJoin = "round";
		for (const d of BRAND_GLYPH_PATHS) ctx.stroke(new Path2D(d));

		return canvas.toDataURL("image/png");
	} catch {
		return null;
	}
}

/** favicon 位图边长：64 足够覆盖 2x/3x 屏幕的 tab 尺寸，同时 data URI 只有几 KB */
export const FAVICON_PNG_SIZE = 64;

export function updateFavicon(color: string): void {
	if (typeof document === "undefined") return;
	let link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
	if (!link) {
		link = document.createElement("link");
		link.rel = "icon";
		document.head.appendChild(link);
	}
	link.type = "image/png";
	const png = renderFaviconPngDataUrl(color, FAVICON_PNG_SIZE);
	if (png) {
		link.setAttribute("sizes", `${FAVICON_PNG_SIZE}x${FAVICON_PNG_SIZE}`);
		link.href = png;
		return;
	}
	// canvas 不可用时退回矢量，至少不会完全没有图标
	link.type = "image/svg+xml";
	link.removeAttribute("sizes");
	link.href = `data:image/svg+xml;utf8,${encodeURIComponent(generateFaviconSvg(color))}`;
}

export function loadFaviconSettings(): FaviconSettings {
	try {
		const raw = localStorage.getItem(FAVICON_SETTINGS_KEY);
		if (!raw) return { ...DEFAULT_FAVICON_SETTINGS };
		return normalizeFaviconSettings(JSON.parse(raw));
	} catch {
		return { ...DEFAULT_FAVICON_SETTINGS };
	}
}

export function applyFavicon(): void {
	const settings = cached ?? loadFaviconSettings();
	const host = typeof window !== "undefined" ? window.location.host : "";
	const color = resolveFaviconColor(settings, host);
	updateFavicon(color);
}

export function saveFaviconSettings(s: FaviconSettings): void {
	const norm = normalizeFaviconSettings(s);
	try {
		localStorage.setItem(FAVICON_SETTINGS_KEY, JSON.stringify(norm));
	} catch {}
	cached = norm;
	applyFavicon();
	for (const l of listeners) l();
}

let cached: FaviconSettings | null = null;
const listeners = new Set<() => void>();

function subscribe(onStoreChange: () => void): () => void {
	listeners.add(onStoreChange);
	return () => {
		listeners.delete(onStoreChange);
	};
}

function getSnapshot(): FaviconSettings {
	if (!cached) cached = loadFaviconSettings();
	return cached;
}

export function useFaviconSettings(): FaviconSettings {
	return useSyncExternalStore(subscribe, getSnapshot);
}
