/**
 * 核心 HTTP 路由挂载（从 server/index.ts 抽离）。
 *
 * 负责最底层的 HTTP 管道：Host 头校验、局域网访问、移动端 CORS、JSON 请求体解析、
 * Setup/鉴权中间件，以及原生 CLI 发现、文件传输、文件预览、
 * 主题/语言包/插件静态资源等核心路由。
 *
 * 所有对 index.ts 内部服务（service / pluginMgr / backgroundExecutors 等）的依赖
 * 都通过 ctx 以「惰性 getter」注入——它们在 index.ts 里晚于本模块调用点创建，
 * 但真正被读取发生在请求到达时，故此处只捕获闭包、不提前求值。
 */
import type { IncomingMessage } from "node:http";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import compression from "compression";
import express, { type Express, type Request, type Response } from "express";
import { mobileCors } from "../mobile-origin.js";
import { httpHostAllowed, isInternalLoopbackRequest } from "../host-guard.js";
import { registerSetupAndAuthRoutes } from "./setup-auth-routes.js";
import { registerTtsRoutes } from "../tts-routes.js";
import { nativeCliDiscoveryHandler } from "../native-cli-routes.js";
import { registerFileTransferRoutes } from "../file-transfer-routes.js";
import { registerChatUploadRoutes } from "./chat-upload-routes.js";
import { registerFilePreviewRoutes } from "./file-preview-routes.js";
import { registerAssetsAndPluginsRoutes } from "./assets-plugins-routes.js";

/** 核心 HTTP 挂载所需的依赖注入面。复杂服务用 any 承接，避免跨模块类型耦合。 */
export interface HttpCoreCtx {
	/** Host 头白名单 */
	allowHosts: string[];
	/** 仅在进程内有效的回环转发凭证，避免内部转发被严格 ALLOW_HOSTS 拦截 */
	internalLoopbackToken?: string;
	/** 读取当前口令（可能运行期被 Setup 页重设） */
	getAuthToken: () => string;
	/** 局域网访问处理（LAN 直连 / 远程桌面），处理完即短路 */
	deviceLanAccess: any;
	/** 移动端 CORS 选项（authorize 内部回指 tokenOk） */
	mobileOriginOptions: any;
	/** 移动推送服务（注册其 HTTP 路由） */
	mobilePush: any;
	/** Setup 引导页门禁中间件 */
	setupGate: any;
	dataDir: string;
	host: string;
	port: number;
	allowOrigins: string[];
	isTlsRequest: (req: IncomingMessage) => boolean;
	isSelfAuthenticatedWebhook: (req: Request) => boolean;
	/** Setup 页重设口令后回写 index.ts 的 AUTH_TOKEN */
	setAuthToken: (next: string) => void;
	findProxyHit: (path: string) => any;
	handleSuperagentWebhook: (provider: string, req: Request, res: Response) => void;
	/** 惰性读取多引擎服务门面 */
	getService: () => any;
	/** 惰性读取插件管理器 */
	getPluginMgr: () => any;
	/** 惰性读取远程 SSH 服务（文件预览用） */
	getRemoteSshService: () => any;
	/** 工作区路径解析（文件预览用，来自 agent-service） */
	resolveWorkspacePath: (cwd: string, raw: string) => any;
	/** 默认工作区 */
	defaultCwd: string;
	/** 单客户端最大上传字节数（文件传输用） */
	getMaxUploadBytes: (clientId: string) => number;
	/** 单客户端工作区单文件最大上传字节数（HTTP 流式上传用，最高 2048 MB） */
	getWorkspaceMaxUploadBytes?: (clientId: string) => number;
	/** 单客户端聊天附件最大上传字节数（HTTP 聊天上传用） */
	getChatUploadMaxBytes?: (clientId: string) => number;
	/** 终端 tab 是否启用（原生 CLI 发现用） */
	isTerminalTabAllowed: () => boolean;
	/** 应用包根目录 */
	pkgRoot: string;
	/** 语言包基址 */
	localeBaseUrl: string;
	/** 应用版本号 */
	appVersion: () => string;
}

/**
 * 响应压缩过滤：显式跳过 206/Content-Range、SSE（text/event-stream）与 no-transform，避免破坏 Range 语义或缓冲流式事件。
 */
export function shouldCompressResponse(req: Request, res: Response): boolean {
	if (res.statusCode === 206 || res.getHeader("Content-Range")) return false;
	if (req.headers["x-no-compression"]) return false;
	const contentType = res.getHeader("Content-Type");
	const ctText = Array.isArray(contentType) ? contentType.join(" ") : String(contentType ?? "");
	if (/text\/event-stream/i.test(ctText)) return false;
	const cacheControl = res.getHeader("Cache-Control");
	const ccText = Array.isArray(cacheControl) ? cacheControl.join(" ") : String(cacheControl ?? "");
	if (/\bno-transform\b/i.test(ccText)) return false;
	if (!ctText && typeof req.headers.accept === "string" && /\btext\/event-stream\b/i.test(req.headers.accept)) {
		return false;
	}
	return compression.filter(req, res);
}

/**
 * 在 app 上挂载核心 HTTP 中间件与路由，返回供 WS 升级 / 设备接口复用的 tokenOk。
 */
export function registerHttpCoreRoutes(app: Express, ctx: HttpCoreCtx): { tokenOk: any } {
	// 1) Host 头校验：只放行已知 Host，防 DNS rebinding。
	app.use((req, res, next) => {
		const hostHeader = req.headers.host;
		if (
			typeof hostHeader === "string" &&
			!isInternalLoopbackRequest(req, ctx.internalLoopbackToken) &&
			!httpHostAllowed(hostHeader, { allowHosts: ctx.allowHosts, hasAuthToken: Boolean(ctx.getAuthToken()) })
		) {
			res.status(403).end("host not allowed");
			return;
		}
		next();
	});
	// 2) 局域网访问（LAN 直连 / 远程桌面）优先处理，处理完即短路。
	app.use((req, res, next) => {
		if (!ctx.deviceLanAccess.handleRequest(req, res)) next();
	});
	// 3) 移动端 CORS。
	app.use(mobileCors(ctx.mobileOriginOptions));
	// 3.5) 响应压缩前移至全部业务路由之前，显式跳过 SSE 流，避免压坏流式推送。
	app.use(compression({ threshold: 256, filter: shouldCompressResponse }));

	// 4) 请求体解析：鉴权前仅对 superagent webhook 保留 1mb 原始字节验签；10mb 通用 JSON 解析延后到鉴权之后，避免未认证请求分配大内存。
	const superagentWebhookPaths = new Set(["/api/superagent/webhooks/github", "/api/superagent/webhooks/feishu"]);
	const isSuperagentWebhook = (req: { method?: string; url?: string }) =>
		req.method === "POST" && superagentWebhookPaths.has((req.url ?? "").split("?")[0]);
	const webhookJson = express.json({
		limit: "1mb",
		type: () => true,
		verify: (req, _res, buffer) => {
			if (isSuperagentWebhook(req)) (req as IncomingMessage & { rawBody: Buffer }).rawBody = Buffer.from(buffer);
		},
	});
	app.use((req, res, next) => {
		if (!isSuperagentWebhook(req)) {
			next();
			return;
		}
		webhookJson(req, res, next);
	});

	// 5) Setup 引导页 / 口令表单登录 / 全局鉴权中间件（必须在核心业务路由之前）。
	const { tokenOk } = registerSetupAndAuthRoutes(app, {
		dataDir: ctx.dataDir,
		host: ctx.host,
		port: ctx.port,
		allowHosts: ctx.allowHosts,
		allowOrigins: ctx.allowOrigins,
		setupGate: ctx.setupGate,
		getAuthToken: ctx.getAuthToken,
		setAuthToken: ctx.setAuthToken,
		isTlsRequest: ctx.isTlsRequest,
		isSuperagentWebhook,
		isSelfAuthenticatedWebhook: ctx.isSelfAuthenticatedWebhook,
		findProxyHit: ctx.findProxyHit,
		handleSuperagentWebhook: ctx.handleSuperagentWebhook,
	});

	// 5.5) 已认证路由与自鉴权 webhook 的默认 JSON 请求体解析（chat-upload 走流式原始字节跳过）。
	const isChatUpload = (req: { method?: string; path?: string; url?: string }) => {
		const normalizedPath = (req.path ?? (req.url ?? "").split("?")[0] ?? "").replace(/\/+$/, "");
		return req.method === "POST" && normalizedPath === "/api/chat-upload";
	};
	const defaultJson = express.json({ limit: "10mb" });
	app.use((req, res, next) => {
		if (isChatUpload(req) || isSuperagentWebhook(req)) {
			next();
			return;
		}
		defaultJson(req, res, next);
	});

	// 6) 核心业务路由（全部位于鉴权中间件之后）。
	ctx.mobilePush.registerRoutes(app);
	registerTtsRoutes(app);

	app.get(
		"/api/native-cli/discovery",
		nativeCliDiscoveryHandler(() => ctx.isTerminalTabAllowed()),
	);

	registerFileTransferRoutes(
		app,
		(clientId) => ctx.getService().get(clientId)?.cwd,
		undefined,
		ctx.getMaxUploadBytes,
		ctx.getWorkspaceMaxUploadBytes,
	);
	registerChatUploadRoutes(app, {
		dataDir: ctx.dataDir,
		getChatUploadMaxBytes: ctx.getChatUploadMaxBytes ?? (() => 20 * 1024 * 1024),
	});

	registerFilePreviewRoutes(app, {
		defaultCwd: ctx.defaultCwd,
		getClientRoot: (clientId) => ctx.getService().get(clientId)?.cwd,
		getRemoteSshService: ctx.getRemoteSshService,
		resolveWorkspacePath: ctx.resolveWorkspacePath,
	});

	registerAssetsAndPluginsRoutes(app, {
		pkgRoot: ctx.pkgRoot,
		dataDir: ctx.dataDir,
		localeBaseUrl: ctx.localeBaseUrl,
		appVersion: ctx.appVersion,
		getClientWorkspace: (clientId) => {
			const cs = ctx.getService().get(clientId);
			return cs ? { cwd: cs.cwd, roots: cs.workspaceRoots } : undefined;
		},
		getPluginMgr: ctx.getPluginMgr,
	});

	return { tokenOk };
}

const devNoCacheMemo = new Map<
	string,
	{ mtimeMs: number; ctimeMs: number; size: number; ino: number; value: boolean | undefined }
>();

/**
 * 静态前端资源：读取 dev 免缓存开关（从客户端状态全局设置块里取）。
 * 按文件 stat 元数据做轻量缓存，避免每次 SPA 请求重复同步读盘与 JSON.parse。
 * 单独暴露供 index.ts 传给 registerWebDistRoutes。
 */
export function readDevNoCacheSetting(dataDir: string): boolean | undefined {
	const filePath = join(dataDir, "client-state.json");
	try {
		const st = statSync(filePath);
		const cached = devNoCacheMemo.get(filePath);
		if (
			cached &&
			cached.mtimeMs === st.mtimeMs &&
			cached.ctimeMs === st.ctimeMs &&
			cached.size === st.size &&
			cached.ino === st.ino
		) {
			return cached.value;
		}
		const raw = readFileSync(filePath, "utf8");
		const all = JSON.parse(raw) as Record<string, { settings?: { devNoCache?: unknown } }>;
		const v = all["__settings__"]?.settings?.devNoCache;
		const value = typeof v === "boolean" ? v : undefined;
		if (devNoCacheMemo.size > 32) devNoCacheMemo.clear();
		devNoCacheMemo.set(filePath, {
			mtimeMs: st.mtimeMs,
			ctimeMs: st.ctimeMs,
			size: st.size,
			ino: st.ino,
			value,
		});
		return value;
	} catch {
		devNoCacheMemo.delete(filePath);
		return undefined;
	}
}

/**
 * 静态前端资源：计算前端构建 id（按 index.html 的 mtimeMs 与 size 缓存）。
 * 仅前端重新构建而未重启后端时可自动感知新 buildId，避免下发过期值触发客户端反复重载。
 */
export function createBuildId(webDist: string): () => string {
	const indexPath = join(webDist, "index.html");
	let cachedSig: string | null = null;
	let cache = "";
	return () => {
		try {
			const stat = statSync(indexPath);
			const sig = `${stat.mtimeMs}:${stat.size}`;
			if (cachedSig === sig) return cache;
			const html = readFileSync(indexPath, "utf8");
			cache =
				html.match(/<meta\s+name="pi-web-build-id"\s+content="([^"]+)"/)?.[1] ??
				html.match(/(?:\/|\.\/)assets\/index-([A-Za-z0-9_-]+)\.js/)?.[1] ??
				"";
			cachedSig = sig;
			return cache;
		} catch {
			cachedSig = null;
			cache = "";
			return "";
		}
	};
}
