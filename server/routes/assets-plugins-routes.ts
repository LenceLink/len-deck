import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import express, { type Express } from "express";
import { proxyHttp } from "../http-proxy.js";
import {
	installPack,
	isKnownPack,
	listPacks,
	loadServerStrings,
	readPackFile,
	removePack,
	resolveSystemDefaultLocale,
	unloadServerStrings,
} from "../locales.js";
import { resolvePluginClientFile, resolvePluginSharedFile, type PluginManager } from "../plugins.js";
import { listThemes, readThemeCssAsync, resolveThemeFile } from "../themes.js";
import { createLogger } from "../logger.js";

const assetsLog = createLogger("assets");

export interface AssetsPluginsRouteDeps {
	pkgRoot: string;
	dataDir: string;
	localeBaseUrl: string;
	appVersion: () => string;
	getClientWorkspace: (clientId: string) => { cwd: string; roots: readonly string[] | undefined } | undefined;
	getPluginMgr: () => PluginManager;
}

export interface WebDistRouteDeps {
	pkgRoot: string;
	webDist: string;
	readDevNoCacheSetting: () => boolean | undefined;
	isRestartChild: boolean;
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** 从 Cookie 头中提取并校验前端写入的主题背景色，非法值一律忽略 */
export function parseThemeBgCookie(cookieHeader: string | string[] | undefined): string | null {
	const rawHeader = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
	if (!rawHeader) return null;
	for (const part of rawHeader.split(";")) {
		const eqIdx = part.indexOf("=");
		if (eqIdx <= 0) continue;
		const key = part.slice(0, eqIdx).trim();
		if (key !== "pi_theme_bg") continue;
		const rawVal = part.slice(eqIdx + 1).trim();
		if (!rawVal) return null;
		let decoded = rawVal;
		try {
			decoded = decodeURIComponent(rawVal);
		} catch {
			return null;
		}
		const trimmed = decoded.trim();
		if (HEX_COLOR_RE.test(trimmed)) return trimmed;
		return null;
	}
	return null;
}

/** 按当前主题色覆写 PWA manifest 的启动底色与标题栏色 */
export function buildDynamicManifest(rawJson: string, themeBg: string | null): string {
	if (!themeBg || !HEX_COLOR_RE.test(themeBg)) return rawJson;
	try {
		const parsed = JSON.parse(rawJson) as Record<string, unknown>;
		parsed.background_color = themeBg;
		parsed.theme_color = themeBg;
		return JSON.stringify(parsed, null, "\t");
	} catch {
		return rawJson;
	}
}

function splatParam(req: { params: unknown }): string {
	const v = (req.params as unknown as Record<string, string | string[] | undefined>).splat;
	if (Array.isArray(v)) return v.join("/");
	return String(v ?? "");
}

/**
 * 注册主题、语言包与插件静态/API 代理路由。
 */
export function registerAssetsAndPluginsRoutes(app: Express, deps: AssetsPluginsRouteDeps): void {
	const { pkgRoot, dataDir, localeBaseUrl, appVersion, getClientWorkspace, getPluginMgr } = deps;
	const BUILTIN_THEMES_DIR = join(pkgRoot, "themes");
	const USER_THEMES_DIR = join(dataDir, "themes");
	const DEFAULT_LOCALE = resolveSystemDefaultLocale();
	const PLUGINS_DIR = join(dataDir, "plugins");
	const PLUGIN_SHARED_DIR = join(pkgRoot, "plugin-sdk");

	app.get("/api/themes", (_req, res) => {
		res.json({ themes: listThemes(BUILTIN_THEMES_DIR, USER_THEMES_DIR) });
	});

	app.get("/api/locales", (_req, res) => {
		res.json({ packs: listPacks(dataDir), defaultLocale: DEFAULT_LOCALE });
	});

	app.get("/api/locales/:code", (req, res) => {
		const code = String(req.params.code ?? "");
		if (!isKnownPack(code)) {
			res.status(404).end("unknown locale");
			return;
		}
		const pack = readPackFile(dataDir, code);
		if (!pack) {
			res.status(404).end("locale not installed");
			return;
		}
		res.setHeader("Cache-Control", "no-cache");
		res.json(pack);
	});

	app.post("/api/locales/:code/install", async (req, res) => {
		const code = String(req.params.code ?? "");
		if (!isKnownPack(code)) {
			res.status(400).json({ error: `unknown locale: ${code}` });
			return;
		}
		try {
			const meta = await installPack(dataDir, code, { baseUrl: localeBaseUrl, version: appVersion() });
			loadServerStrings(dataDir);
			res.json({ ok: true, ...meta });
		} catch (e) {
			assetsLog.warn("locale_install_failed", {
				code,
				error: e instanceof Error ? e.message.slice(0, 500) : String(e).slice(0, 500),
			});
			res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
		}
	});

	app.delete("/api/locales/:code", (req, res) => {
		const code = String(req.params.code ?? "");
		if (!isKnownPack(code)) {
			res.status(404).end("unknown locale");
			return;
		}
		if (!removePack(dataDir, code)) {
			res.status(404).end("locale not installed");
			return;
		}
		unloadServerStrings(code);
		res.json({ ok: true });
	});

	app.get("/themes/bases/:name.css", async (req, res) => {
		if (!/^[A-Za-z0-9_-]+$/.test(req.params.name)) {
			res.status(404).end("base not found");
			return;
		}
		const baseFile = join(BUILTIN_THEMES_DIR, "bases", `${req.params.name}.css`);
		try {
			const info = await stat(baseFile);
			if (!info.isFile()) {
				res.status(404).end("base not found");
				return;
			}
		} catch {
			res.status(404).end("base not found");
			return;
		}
		res.setHeader("Content-Type", "text/css; charset=utf-8");
		res.setHeader("Cache-Control", "no-cache");
		res.sendFile(baseFile);
	});

	app.get("/themes/:id.css", async (req, res) => {
		const file = resolveThemeFile(BUILTIN_THEMES_DIR, USER_THEMES_DIR, req.params.id);
		if (!file) {
			res.status(404).end("theme not found");
			return;
		}
		res.setHeader("Content-Type", "text/css; charset=utf-8");
		res.setHeader("Cache-Control", "no-cache");
		const css = await readThemeCssAsync(file);
		res.send(css);
	});

	app.all(["/plugins-api/:id/*splat", "/plugins-api/:id"], (req, res) => {
		const rest = splatParam(req);
		const cid = typeof req.query.clientId === "string" ? req.query.clientId : "";
		const workspace = cid ? getClientWorkspace(cid) : undefined;
		if (cid && !workspace) {
			res.status(400).json({ error: "Unknown client workspace" });
			return;
		}
		getPluginMgr().handleHttp(
			String(req.params.id ?? ""),
			req.method,
			rest,
			req,
			res,
			workspace ? { cwd: workspace.cwd, roots: workspace.roots ? [...workspace.roots] : [] } : undefined,
		);
	});

	app.use((req, res, next) => {
		const hit = getPluginMgr().findProxy(req.path);
		if (!hit) {
			next();
			return;
		}
		proxyHttp(hit, req, res);
	});

	app.get("/plugins/:id/client/*splat", (req, res) => {
		const rest = splatParam(req);
		if (getPluginMgr().isDomBundleBlocked(String(req.params.id ?? ""))) {
			res.status(403).end("dom access not granted (settings > plugins > grant)");
			return;
		}
		const abs = resolvePluginClientFile(PLUGINS_DIR, req.params.id, rest);
		if (!abs) {
			res.status(404).end("plugin not found");
			return;
		}
		if (/\.(mjs|js)$/.test(abs)) {
			res.setHeader("Content-Type", "text/javascript; charset=utf-8");
		}
		res.setHeader("Cache-Control", "no-cache");
		res.sendFile(abs, { dotfiles: "allow" }, (err) => {
			if (err && !res.headersSent)
				res
					.status((err as NodeJS.ErrnoException & { statusCode?: number }).statusCode === 404 ? 404 : 500)
					.end("not found");
		});
	});

	app.get("/plugins-shared/*splat", (req, res) => {
		const rest = splatParam(req);
		const abs = resolvePluginSharedFile(PLUGIN_SHARED_DIR, rest);
		if (!abs || !existsSync(abs)) {
			res.status(404).end("shared module not found");
			return;
		}
		if (/\.(mjs|js)$/.test(abs)) {
			res.setHeader("Content-Type", "text/javascript; charset=utf-8");
		}
		res.setHeader("Cache-Control", "no-cache");
		res.sendFile(abs, { dotfiles: "allow" }, (err) => {
			if (err && !res.headersSent)
				res
					.status((err as NodeJS.ErrnoException & { statusCode?: number }).statusCode === 404 ? 404 : 500)
					.end("not found");
		});
	});
}

/**
 * 注册前端静态资源（含预生成 Brotli 优先返回）与 SPA Fallback 路由（须在 DeviceCenter 等后端路由之后挂载）。
 */
export function registerWebDistRoutes(app: Express, deps: WebDistRouteDeps): void {
	const { pkgRoot, webDist, readDevNoCacheSetting, isRestartChild } = deps;
	if (existsSync(webDist)) {
		// 优先返回构建期预生成的 Brotli (.br) 静态资源，降低外网/弱网传输体积
		app.use("/assets", (req, res, next) => {
			if (req.method !== "GET" && req.method !== "HEAD") return next();
			const ae = req.headers["accept-encoding"];
			const acceptBr =
				typeof ae === "string"
					? /\bbr\b/i.test(ae)
					: Array.isArray(ae) && (ae as string[]).some((v) => /\bbr\b/i.test(v));
			if (!acceptBr) return next();
			const rel = req.path.replace(/^\/+/, "");
			if (!rel || rel.includes("..") || (!rel.endsWith(".js") && !rel.endsWith(".css"))) return next();
			const brPath = join(webDist, "assets", `${rel}.br`);
			if (!existsSync(brPath)) return next();
			res.setHeader("Content-Encoding", "br");
			res.setHeader("Vary", "Accept-Encoding");
			res.setHeader(
				"Content-Type",
				rel.endsWith(".js") ? "application/javascript; charset=utf-8" : "text/css; charset=utf-8",
			);
			res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
			return res.sendFile(brPath);
		});
		app.get("/manifest.webmanifest", async (req, res, next) => {
			try {
				const raw = await readFile(join(webDist, "manifest.webmanifest"), "utf8");
				const themeBg = parseThemeBgCookie(req.headers.cookie);
				const body = buildDynamicManifest(raw, themeBg);
				res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
				res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
				res.setHeader("Vary", "Cookie");
				res.send(body);
			} catch {
				next();
			}
		});
		app.use(
			express.static(webDist, {
				setHeaders(res, filePath) {
					if (filePath.includes(`${sep}assets${sep}`)) {
						res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
					} else if (filePath.endsWith(`${sep}index.html`) || filePath.endsWith(`${sep}sw.js`)) {
						// 确保 HTML 入口与 Service Worker 始终拉取最新版本
						res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
					}
				},
			}),
		);
		app.use((req, res, next) => {
			const p = req.path;
			if (
				p.startsWith("/assets/") ||
				p.startsWith("/icons/") ||
				p === "/favicon.svg" ||
				p === "/icon.ico" ||
				p === "/manifest.webmanifest"
			) {
				res.status(404).end();
				return;
			}
			next();
		});
		app.get(/^\/(?!api\/|ws).*/, (_req, res) => {
			const devCache = process.env.PI_WEB_DEV_CACHE;
			const fromSource = existsSync(join(pkgRoot, ".git"));
			const envDefault = devCache !== undefined ? devCache !== "0" : fromSource;
			const stored = readDevNoCacheSetting();
			const noStore = stored ?? envDefault;
			res.setHeader("Cache-Control", noStore ? "no-store" : "public, max-age=0");
			res.sendFile(join(webDist, "index.html"), { dotfiles: "allow" }, (err) => {
				if (err && !res.headersSent) {
					assetsLog.warn("index_html_serve_failed", {
						error: err.message.slice(0, 500),
					});
					res.status(503).send("正在更新 pi-web-ui，请稍后刷新…");
				}
			});
		});
	} else if (isRestartChild) {
		console.error(
			"✖ 更新后的安装不完整（缺少 web/dist/index.html）。\n" +
				"  请手动执行 npm i -g pi-web-ui@latest 修复后重新启动。",
		);
		process.exit(1);
	}
}
