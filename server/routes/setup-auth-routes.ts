import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import { buildPiWebTokenCookie, decodeCookieToken } from "../auth-cookie.js";
import { AUTH_ERROR_PARAM, AUTH_LOGIN_PATH, loginFailureLocation, sanitizeNextPath } from "../auth-login.js";
import { authBlocked, noteAuthFailure, resetAuth } from "../auth-throttle.js";
import { proxyHttp, type ProxyHit } from "../http-proxy.js";
import { listPacks } from "../locales.js";
import { isLoopbackAddress, loadServerFileConfig, saveServerFileConfig, tokenWarning } from "../server-config.js";
import { saveSetupConfig } from "../setup-config.js";
import { renderSetupHtml } from "../setup-page.js";
import { buildLangCookie, readLangCookie, renderUnauthorizedHtml, resolvePageLang } from "../unauthorized-page.js";
import { createLogger } from "../logger.js";

const authLog = createLogger("auth");

export interface SetupAuthRouteDeps {
	dataDir: string;
	host: string;
	port: number;
	allowHosts: string[];
	allowOrigins: string[];
	setupGate: RequestHandler;
	getAuthToken: () => string;
	setAuthToken: (next: string) => void;
	isTlsRequest: (req: IncomingMessage) => boolean;
	isSuperagentWebhook: (req: { method?: string; url?: string }) => boolean;
	isSelfAuthenticatedWebhook: (req: Request) => boolean;
	findProxyHit: (path: string) => ProxyHit | undefined;
	handleSuperagentWebhook: (provider: string, req: Request, res: Response) => void;
}

export interface SetupAuthHelpers {
	tokenOk: (req: { headers: IncomingMessage["headers"]; url?: string; socket?: { remoteAddress?: string } }) => boolean;
}

function requestTokens(req: { headers: IncomingMessage["headers"]; url?: string }): string[] {
	const out: string[] = [];
	const auth = req.headers.authorization;
	if (typeof auth === "string" && auth.startsWith("Bearer ")) out.push(auth.slice(7).trim());
	const header = req.headers["x-pi-token"];
	if (typeof header === "string") out.push(header.trim());
	try {
		const q = new URL(req.url ?? "/", "http://localhost").searchParams.get("token");
		if (q) out.push(q.trim());
	} catch {}
	const cookie = req.headers.cookie;
	if (typeof cookie === "string") {
		for (const part of cookie.split(";")) {
			const [k, ...rest] = part.trim().split("=");
			if (k !== "pi_web_token") continue;
			const raw = rest.join("=").trim();
			if (!raw) continue;
			out.push(raw);
			const decoded = decodeCookieToken(raw);
			if (decoded !== raw) out.push(decoded);
		}
	}
	return out.filter(Boolean);
}

function cookieToken(req: { headers: IncomingMessage["headers"] }): string {
	const cookie = req.headers.cookie;
	if (typeof cookie !== "string") return "";
	for (const part of cookie.split(";")) {
		const [k, ...rest] = part.trim().split("=");
		if (k === "pi_web_token") return decodeCookieToken(rest.join("=").trim());
	}
	return "";
}

/**
 * 注册 Setup 引导页、口令表单登录与全局鉴权中间件，并导出 `tokenOk` 供 WS 升级与设备接口复用。
 */
export function registerSetupAndAuthRoutes(app: Express, deps: SetupAuthRouteDeps): SetupAuthHelpers {
	const {
		dataDir,
		host,
		port,
		allowHosts,
		allowOrigins,
		setupGate,
		getAuthToken,
		setAuthToken,
		isTlsRequest,
		isSuperagentWebhook,
		isSelfAuthenticatedWebhook,
		findProxyHit,
		handleSuperagentWebhook,
	} = deps;

	const sameSecret = (candidate: string): boolean => {
		const a = createHash("sha256").update(candidate).digest();
		const b = createHash("sha256").update(getAuthToken()).digest();
		return timingSafeEqual(a, b);
	};

	const tokenOk: SetupAuthHelpers["tokenOk"] = (req) => {
		// 口令失败计数的唯一接入点（issue #969）：cookie / `?token=` / header / Bearer / WS 升级全部经过这里
		const address = req.socket?.remoteAddress;
		if (authBlocked(address)) return false;
		const candidates = requestTokens(req);
		// 未携带任何口令的请求（登录页 HTML、静态资源、轮询探针）不是「猜错口令」，不计失败次数。
		// 否则打开/刷新一次登录页就会累加多次，8 次即锁死该来源 60 秒，期间输对口令也登不上。
		if (candidates.length === 0) return false;
		if (candidates.some(sameSecret)) {
			resetAuth(address);
			return true;
		}
		noteAuthFailure(address);
		return false;
	};

	const livePreviewCapability = (req: { method: string; path: string }): ProxyHit | undefined => {
		if (req.method !== "GET" && req.method !== "HEAD") return undefined;
		const candidate = /^\/__live-preview\/[a-f0-9]{64}(?=\/|$)/.exec(req.path)?.[0];
		if (!candidate) return undefined;
		const hit = findProxyHit(req.path);
		if (!hit || hit.pluginId !== "live-preview" || !/^\/__live-preview\/[a-f0-9]{64}$/.test(hit.prefix)) {
			return undefined;
		}
		if (
			!timingSafeEqual(
				createHash("sha256").update(candidate).digest(),
				createHash("sha256").update(hit.prefix).digest(),
			)
		) {
			return undefined;
		}
		return hit;
	};

	app.get("/setup", setupGate, (_req, res) => {
		res.setHeader("Content-Type", "text/html; charset=utf-8");
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
		res.end(renderSetupHtml());
	});

	app.get("/api/setup/status", setupGate, (_req, res) => {
		const authToken = getAuthToken();
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
		res.json({
			ok: true,
			token: authToken,
			tokenSet: authToken.length > 0,
			tokenWarning: authToken ? tokenWarning(authToken) : "",
			host,
			port,
			allowHosts: allowHosts.join(","),
			allowOrigins: allowOrigins.join(","),
			configFile: `${dataDir}/server-config.json`,
		});
	});

	app.post("/api/setup/save", setupGate, express.json({ limit: "64kb" }), async (req, res) => {
		const result = await saveSetupConfig(
			req.body,
			loadServerFileConfig(dataDir),
			{ token: getAuthToken(), host, port, allowHosts, allowOrigins },
			(next) => saveServerFileConfig(dataDir, next),
		);
		if (!result.ok) {
			res.status(result.status).json({ ok: false, error: result.error });
			return;
		}
		setAuthToken(result.nextToken);
		if (result.nextToken) {
			res.setHeader(
				"Set-Cookie",
				buildPiWebTokenCookie(encodeURIComponent(result.nextToken), 31536000, isTlsRequest(req)),
			);
		} else if (result.tokenApplied) {
			res.setHeader("Set-Cookie", [buildPiWebTokenCookie("", 0, false), buildPiWebTokenCookie("", 0, true)]);
		}
		res.json({
			ok: true,
			tokenApplied: result.tokenApplied,
			restartRequired: result.restartRequired,
			saved: result.saved,
		});
	});

	app.use((req, res, next) => {
		if (!isSuperagentWebhook(req)) return next();
		const provider = req.path.slice(req.path.lastIndexOf("/") + 1);
		handleSuperagentWebhook(provider, req, res);
	});

	app.post(AUTH_LOGIN_PATH, express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
		const body = (req.body ?? {}) as Record<string, unknown>;
		const submitted = typeof body.token === "string" ? body.token.trim() : "";
		const next = sanitizeNextPath(body.next);
		const address = req.socket?.remoteAddress;
		const authToken = getAuthToken();
		if (authBlocked(address)) {
			res.redirect(303, loginFailureLocation(next));
			return;
		}
		if (authToken && submitted && sameSecret(submitted)) {
			resetAuth(address);
			res.setHeader("Set-Cookie", buildPiWebTokenCookie(encodeURIComponent(authToken), 31536000, isTlsRequest(req)));
			res.redirect(303, next);
			return;
		}
		if (authToken && submitted) noteAuthFailure(address);
		res.redirect(303, loginFailureLocation(next));
	});

	app.use((req, res, next) => {
		const preview = livePreviewCapability(req);
		if (preview) {
			proxyHttp(preview, req, res);
			return;
		}
		const authToken = getAuthToken();
		if (!authToken) {
			next();
			return;
		}
		// 健康检查与自鉴权 webhook 免口令放行，必须早于 tokenOk()，避免无口令探针触发 authFailure 计数锁死登录
		if (req.path === "/api/health" || isSelfAuthenticatedWebhook(req)) {
			next();
			return;
		}
		const ok = tokenOk(req);
		const cookie = cookieToken(req);
		const secure = isTlsRequest(req);
		if (ok) {
			if (!sameSecret(cookie)) {
				res.setHeader("Set-Cookie", buildPiWebTokenCookie(encodeURIComponent(authToken), 31536000, secure));
			}
		} else if (cookie) {
			res.setHeader("Set-Cookie", [buildPiWebTokenCookie("", 0, false), buildPiWebTokenCookie("", 0, true)]);
		}
		if (ok) {
			next();
			return;
		}
		// 仅记录是否存在候选凭据，绝不输出 token/cookie 原文
		authLog.debug("auth_rejected", {
			remote: req.socket?.remoteAddress ?? "",
			path: req.path,
			hadCookie: Boolean(cookie),
			hasTokenCandidate: requestTokens(req).length > 0,
		});
		const isHtml = Boolean(req.headers.accept?.includes("text/html"));
		if (isHtml) {
			const isLoopback = isLoopbackAddress(req.socket?.remoteAddress);
			res.status(401);
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
			const installedLangs = listPacks(dataDir)
				.filter((pack) => pack.installed)
				.map((pack) => ({ code: pack.code, nativeName: pack.nativeName }));
			const availableLangs = [
				{ code: "zh", nativeName: "简体中文" },
				{ code: "en", nativeName: "English" },
				...installedLangs,
			];
			const resolvedLang = resolvePageLang({
				query: req.query?.lang,
				cookie: readLangCookie(req.headers.cookie),
				acceptLanguage: req.headers["accept-language"],
				available: availableLangs.map((l) => l.code),
			});
			if (resolvedLang.explicit) {
				const prior = res.getHeader("Set-Cookie");
				const cookies = Array.isArray(prior) ? [...prior] : prior ? [String(prior)] : [];
				cookies.push(buildLangCookie(resolvedLang.lang));
				res.setHeader("Set-Cookie", cookies);
			}
			const nextTarget = new URL(req.originalUrl ?? "/", "http://localhost");
			nextTarget.searchParams.delete("lang");
			res.send(
				renderUnauthorizedHtml({
					isLoopback,
					isStaleCookie: Boolean(cookie),
					port,
					authFailed: req.query?.[AUTH_ERROR_PARAM] !== undefined,
					nextPath: sanitizeNextPath(nextTarget.pathname + nextTarget.search),
					lang: resolvedLang.lang,
					langs: availableLangs,
				}),
			);
			return;
		}
		res
			.status(401)
			.send(
				cookie
					? "unauthorized: PI_WEB_TOKEN required — 服务端口令已变更？已清除旧 token cookie，请用当前 ?token= 重新进入"
					: "unauthorized: PI_WEB_TOKEN required (?token=…)",
			);
	});

	return { tokenOk };
}
