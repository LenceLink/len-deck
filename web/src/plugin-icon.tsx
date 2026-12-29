import type { JSX } from "react";

const ALLOWED_TAGS = new Set([
	"svg",
	"g",
	"path",
	"circle",
	"rect",
	"line",
	"polyline",
	"polygon",
	"ellipse",
	"use",
	"defs",
	"clipPath",
	"linearGradient",
	"radialGradient",
	"stop",
]);

const ALLOWED_ATTRS = new Set([
	"viewBox",
	"xmlns",
	"d",
	"fill",
	"stroke",
	"stroke-width",
	"stroke-linecap",
	"stroke-linejoin",
	"stroke-dasharray",
	"opacity",
	"x",
	"y",
	"x1",
	"y1",
	"x2",
	"y2",
	"cx",
	"cy",
	"r",
	"rx",
	"ry",
	"width",
	"height",
	"points",
	"offset",
	"stop-color",
	"stop-opacity",
	"fill-opacity",
	"stroke-opacity",
	"stroke-miterlimit",
	"fill-rule",
	"clip-rule",
	"vector-effect",
	"preserveAspectRatio",
	"transform",
	"clip-path",
	"id",
	"href",
	"xlink:href",
	"xmlns:xlink",
	"gradientUnits",
	"gradientTransform",
]);

const DROPPED_TAGS = new Set(["script", "style", "title", "desc", "foreignobject"]);

const ALLOWED_TAGS_LC = new Set([...ALLOWED_TAGS].map((tag) => tag.toLowerCase()));
const ALLOWED_ATTRS_LC = new Set([...ALLOWED_ATTRS].map((name) => name.toLowerCase()));

export function isAllowedIconTag(tag: string): boolean {
	return ALLOWED_TAGS_LC.has(tag.toLowerCase());
}

export function isAllowedIconAttr(name: string): boolean {
	return ALLOWED_ATTRS_LC.has(name.toLowerCase());
}

const SANITIZE_SVG_CACHE_LIMIT = 256;
const sanitizeSvgCache = new Map<string, string | null>();

function isUnsafeSvgAttr(name: string, rawValue: string): boolean {
	const lc = name.toLowerCase();
	if (!isAllowedIconAttr(lc) || /^on/i.test(lc)) return true;
	// 剥离 ASCII 控制字符后再做协议与外链校验，防止前导 NUL/控制符绕过
	const value = rawValue.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
	if (/^(javascript|data|vbscript):/i.test(value)) return true;
	// href / xlink:href 仅允许文档内 #fragment 引用，禁止外链或协议跳转
	if ((lc === "href" || lc === "xlink:href") && !/^#[A-Za-z_][\w:.-]*$/.test(value)) return true;
	// fill / stroke / clip-path 等 URL 型属性同样禁止外链 url(...)，仅允许文档内 #fragment
	if (/url\s*\(/i.test(value) && !/^url\(\s*(['"]?)#[A-Za-z_][\w:.-]*\1\s*\)$/i.test(value)) return true;
	return false;
}

export function sanitizeIconSvg(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const s = raw.trim();
	if (!s || s.length > 8192) return null;
	if (!/^<svg[\s>]/.test(s.startsWith("<?xml") ? s.slice(s.indexOf("?>") + 2).trimStart() : s)) return null;
	if (typeof DOMParser === "undefined") {
		if (/<script[\s>]/i.test(s) || /\son\w+\s*=/i.test(s) || /javascript\s*:/i.test(s)) return null;
		return s;
	}
	if (sanitizeSvgCache.has(s)) return sanitizeSvgCache.get(s) ?? null;
	const doc = new DOMParser().parseFromString(s, "image/svg+xml");
	if (doc.querySelector("parsererror")) {
		if (sanitizeSvgCache.size >= SANITIZE_SVG_CACHE_LIMIT) sanitizeSvgCache.clear();
		sanitizeSvgCache.set(s, null);
		return null;
	}
	const root = doc.documentElement;
	if (root.tagName.toLowerCase() !== "svg") {
		if (sanitizeSvgCache.size >= SANITIZE_SVG_CACHE_LIMIT) sanitizeSvgCache.clear();
		sanitizeSvgCache.set(s, null);
		return null;
	}
	const clean = (el: Element): void => {
		for (const child of Array.from(el.children)) {
			const tag = child.tagName.toLowerCase();
			if (!isAllowedIconTag(tag)) {
				if (DROPPED_TAGS.has(tag)) {
					child.remove();
				} else {
					clean(child);
					child.replaceWith(...child.childNodes);
				}
				continue;
			}
			for (const attr of Array.from(child.attributes)) {
				if (isUnsafeSvgAttr(attr.name, attr.value)) {
					child.removeAttribute(attr.name);
				}
			}
			clean(child);
		}
	};
	for (const attr of Array.from(root.attributes)) {
		if (isUnsafeSvgAttr(attr.name, attr.value)) root.removeAttribute(attr.name);
	}
	clean(root);
	const serialized = new XMLSerializer().serializeToString(root);
	if (sanitizeSvgCache.size >= SANITIZE_SVG_CACHE_LIMIT) sanitizeSvgCache.clear();
	sanitizeSvgCache.set(s, serialized);
	return serialized;
}

/** 判断图标字符串是否为可直接展示的字形（如 emoji/符号），过滤掉纯英文图标代号（如 "plus"）。 */
export function isRenderableGlyphIcon(icon?: string): boolean {
	const s = icon?.trim();
	return Boolean(s && !/[a-z]/i.test(s));
}

export function PluginIcon({
	icon,
	iconSvg,
	className,
}: {
	icon?: string;
	iconSvg?: string;
	className?: string;
}): JSX.Element | null {
	const safe = sanitizeIconSvg(iconSvg);
	if (safe) {
		return <span className={className ?? "plugin-icon-svg"} aria-hidden dangerouslySetInnerHTML={{ __html: safe }} />;
	}
	if (isRenderableGlyphIcon(icon)) {
		return (
			<span className={className ? `${className} plugin-icon-glyph` : "plugin-icon-glyph"} aria-hidden>
				{icon!.trim()}
			</span>
		);
	}
	return null;
}
