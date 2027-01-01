import { defaultUrlTransform } from "react-markdown";
import { appUrl } from "./base-url";
import { withToken } from "./auth-token";
import { getClientId } from "./chat/chat-storage";

export function isLoopbackAccess(
	host: string = typeof window !== "undefined" ? window.location.hostname : "",
): boolean {
	if (!host) return false;
	const h = host.toLowerCase().trim();
	if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "[::1]") return true;
	if (h.startsWith("127.")) return true;
	return false;
}

export function isExternalOrProtocolLink(target: string): boolean {
	if (!target) return true;
	const t = target.trim();
	if (
		!t ||
		t.startsWith("#") ||
		t.startsWith("?") ||
		t.startsWith("//") ||
		t.startsWith("pi-file://") ||
		t.startsWith("pi-path://")
	)
		return true;
	if (/^[a-z]:[\\/]/i.test(t) || /^file:\/\//i.test(t) || /^sandbox:/i.test(t)) return false;
	return /^[a-z][a-z\d+.-]*:/i.test(t);
}

export function markdownFileUrlTransform(url: string, key: string): string {
	if ((key === "href" || key === "src") && /^(?:[a-z]:[\\/]|file:\/\/|pi-file:\/\/|pi-path:\/\/|sandbox:)/i.test(url)) {
		return url;
	}
	return defaultUrlTransform(url);
}

/** 路径尾部的行号后缀（支持 `#L12` / `#L12-L34` / `:12` / `:12-34` / `:12:34` / `:40:1-41:230`） */
export interface PathLineAnchor {
	/** 去掉行号后缀的纯路径 */
	path: string;
	/** 统一成服务端 open_path 认识的 `#L` 锚点；没有行号时为空串 */
	lineAnchor: string;
	startLine?: number;
	endLine?: number;
}

/** 把行号统一成 `#L` 锚点（服务端 openPath 与前端 FilePreview 共用这一种格式） */
function formatLineAnchor(start: number, end?: number): string {
	if (!Number.isFinite(start) || start <= 0) return "";
	if (end && Number.isFinite(end) && end >= start) {
		return end === start ? `#L${start}` : `#L${start}-L${end}`;
	}
	return `#L${start}`;
}

/**
 * 拆分路径尾部的行号后缀。
 * 行内代码、Markdown 链接与工具卡片共用：行号必须在调用 open_path 前保留，
 * 否则服务端拿不到 `#L` 锚点，预览只能停在文件顶部。
 */
export function splitPathLineAnchor(raw: string): PathLineAnchor {
	const text = String(raw ?? "");
	const hash = /#L(\d+)(?:-L?(\d+))?$/i.exec(text);
	if (hash) {
		const startLine = Number(hash[1]);
		const endLine = hash[2] ? Number(hash[2]) : undefined;
		return {
			path: text.slice(0, hash.index),
			lineAnchor: formatLineAnchor(startLine, endLine),
			startLine,
			endLine,
		};
	}
	// 冒号后缀只认结尾的 `:行[:列]`、`:行-行` 或 `:行:列-行:列`；外部协议链接在调用前已排除
	const colon = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(text);
	if (colon) {
		const startLine = Number(colon[1]);
		const endLine = colon[2] ? Number(colon[2]) : undefined;
		return {
			path: text.slice(0, colon.index),
			lineAnchor: formatLineAnchor(startLine, endLine),
			startLine,
			endLine,
		};
	}
	return { path: text, lineAnchor: "" };
}

export function normalizeTargetFilePath(raw: string, currentCwd?: string): string {
	let p = raw.trim();
	p = p.replace(/^(?:file:\/\/(?:localhost(?=\/))?|sandbox:(?:\/\/(?:localhost(?=\/))?)?)/i, "");
	try {
		p = decodeURIComponent(p);
	} catch {}
	p = p.replace(/\\/g, "/").replace(/^\/([a-z]:\/)/i, "$1");
	p = p.replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, "");

	if (currentCwd) {
		const normCwd = currentCwd.replace(/\\/g, "/").replace(/\/+$/, "");
		const windows = /^[a-z]:\//i.test(normCwd);
		if ((windows ? p.toLowerCase() : p).startsWith((windows ? normCwd.toLowerCase() : normCwd) + "/")) {
			p = p.slice(normCwd.length + 1);
		}
	}

	return p;
}

export function isHtmlDocumentPath(filePath: string): boolean {
	const lower = filePath.split("?")[0]?.split("#")[0]?.toLowerCase() ?? "";
	return lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml");
}

export function resolveWorkspaceFileUrl(filePath: string, currentCwd?: string): string {
	const clean = normalizeTargetFilePath(filePath, currentCwd);
	const cid = getClientId();

	if (isHtmlDocumentPath(clean)) {
		const isAbs = /^[A-Za-z]:\//.test(clean) || clean.startsWith("/");
		const segs = clean
			.split("/")
			.map((s) => encodeURIComponent(s))
			.join("/");
		const base = isAbs ? `/api/preview/__abs__/${segs}` : `/api/preview/${segs}`;
		// HTML 预览依赖 HttpOnly cookie 鉴权，避免把主口令暴露在 iframe/新窗口的 location.search 中
		return appUrl(`${base}?clientId=${encodeURIComponent(cid)}&allowJs=1`);
	}

	const qs = new URLSearchParams({
		clientId: cid,
		path: clean,
	});
	return withToken(appUrl(`/api/file?${qs}`));
}
