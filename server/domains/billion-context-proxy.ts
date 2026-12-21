import { existsSync, realpathSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createLogger } from "../logger.js";

const biliLog = createLogger("bili-proxy");
let lastUnavailableWarnAt = 0;

export const DEFAULT_CLOUD_CODE_UPSTREAM = "https://daily-cloudcode-pa.googleapis.com";
const DEFAULT_BILI_HOST = "127.0.0.1";
/** 外部独立 bili 代理的默认探活端口顺序（命中首个健康实例即复用；探测不到则直接报错，不再兜底自启子进程） */
export const DEFAULT_EXTERNAL_BILI_PORTS = [18787, 18788, 8787] as const;

export interface BillionContextManagerConfig {
	isEnabled?: () => boolean;
}

export interface BillionContextDriverHandle {
	hasActiveTurn?: () => boolean;
	getActiveProxyKey?: () => string;
	stopPersistentProcess?: () => void;
}

export interface BillionContextProxyEndpoint {
	port: number;
	cloudCodeUrl: string;
}

export interface AgyProxyEnvResult {
	enabled: boolean;
	proxyKey: string;
	env: NodeJS.ProcessEnv;
}

export interface BillionContextProxyState {
	enabled: boolean;
	running: boolean;
	reused: boolean;
	port: number;
	pid: number | null;
}

let isEnabledFn: () => boolean = () => false;
const trackedDrivers = new Set<BillionContextDriverHandle>();

let externalPort = 0;
function setExternalPort(port: number): void {
	externalPort = port;
	(globalThis as { __piBiliActivePort?: number }).__piBiliActivePort = port;
}

/**
 * 配置 billion-context 代理开关读取函数（由服务端主入口注入）
 */
export function configureBillionContextManager({ isEnabled }: BillionContextManagerConfig = {}): void {
	if (typeof isEnabled === "function") {
		isEnabledFn = isEnabled;
	}
}

/**
 * 判断设置中是否已启用 billion-context（默认关闭）
 */
export function isBillionContextEnabled(): boolean {
	try {
		return Boolean(isEnabledFn());
	} catch {
		return false;
	}
}

/**
 * 注册受管理的 Agy/AgyAcp 驱动实例，便于开关切换时统一协调重启或释放代理
 */
export function registerBillionContextDriver(driver: BillionContextDriverHandle | null | undefined): () => void {
	if (!driver) return () => {};
	trackedDrivers.add(driver);
	return () => {
		trackedDrivers.delete(driver);
	};
}

/**
 * 将回环地址追加到 NO_PROXY，避免代理环境变量把本地 127.0.0.1 流量转走到外部 HTTP 代理
 */
export function mergeLoopbackNoProxy(raw: string | undefined): string {
	const parts: string[] = [];
	const seen = new Set<string>();
	for (const item of String(raw || "").split(",")) {
		const trimmed = item.trim();
		if (!trimmed) continue;
		const key = trimmed.toLowerCase();
		if (!seen.has(key)) {
			seen.add(key);
			parts.push(trimmed);
		}
	}
	for (const host of ["127.0.0.1", "localhost"]) {
		if (!seen.has(host)) {
			seen.add(host);
			parts.push(host);
		}
	}
	return parts.join(",");
}

/**
 * 解析 bili 可执行文件路径，兼容未把 /usr/local/bin 写入 PATH 的 systemd 环境
 */
export function resolveBiliBinary(): string {
	const configured = process.env.PI_WEB_BILI_BIN?.trim();
	if (configured) return configured;
	for (const candidate of ["/usr/local/bin/bili", "/usr/bin/bili"]) {
		if (existsSync(candidate)) return candidate;
	}
	if (process.platform === "win32") {
		const candidates = [
			process.env.APPDATA
				? path.join(process.env.APPDATA, "npm", "node_modules", "billion-context", "dist", "index.js")
				: "",
			path.join(path.dirname(process.execPath), "node_modules", "billion-context", "dist", "index.js"),
		].filter(Boolean);
		for (const candidate of candidates) {
			if (existsSync(candidate)) return candidate;
		}
	}
	return "bili";
}

const BILI_PROBE_TIMEOUT_MS = 3000;
const BILI_PROBE_RETRY_DELAY_MS = 300;
const BILI_HEALTH_MAX_BYTES = 64 * 1024;
const BILI_STATS_MAX_BYTES = 4 * 1024 * 1024;

interface ProbeJsonResult {
	ok: boolean;
	timedOut: boolean;
}

function probeBiliJson(
	host: string,
	port: number,
	endpointPath: string,
	validate: (parsed: Record<string, unknown>) => boolean,
	maxBytes: number,
	timeoutMs = BILI_PROBE_TIMEOUT_MS,
): Promise<ProbeJsonResult> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (ok: boolean, timedOut = false) => {
			if (settled) return;
			settled = true;
			resolve({ ok, timedOut });
		};
		const req = http.get({ host, port, path: endpointPath, timeout: timeoutMs }, (res) => {
			if (res.statusCode !== 200) {
				res.resume();
				finish(false);
				return;
			}
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			res.on("data", (chunk: Buffer | string) => {
				const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk;
				totalBytes += buf.byteLength;
				// 超出上限直接中止，避免截断后 JSON.parse 误判或无限缓冲
				if (totalBytes > maxBytes) {
					res.destroy();
					finish(false);
					return;
				}
				chunks.push(buf);
			});
			res.on("end", () => {
				if (settled) return;
				try {
					const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
					finish(Boolean(parsed && typeof parsed === "object" && validate(parsed)));
				} catch {
					finish(false);
				}
			});
			res.on("error", () => finish(false));
		});
		req.on("timeout", () => {
			req.destroy();
			finish(false, true);
		});
		req.on("error", () => finish(false));
	});
}

async function probeBiliInstanceOnce(host: string, port: number, timeoutMs: number): Promise<ProbeJsonResult> {
	// 优先请求轻量的 /__bili/health（固定体积，不随历史会话增长）
	const health = await probeBiliJson(
		host,
		port,
		"/__bili/health",
		(parsed) => parsed.ok === true && (typeof parsed.version === "string" || typeof parsed.pid === "number"),
		BILI_HEALTH_MAX_BYTES,
		timeoutMs,
	);
	if (health.ok) return health;
	// 兼容旧版或仅实现 /__bili/stats 的场景，放宽至 4MB 上限
	const stats = await probeBiliJson(
		host,
		port,
		"/__bili/stats",
		(parsed) => Array.isArray(parsed.sessions),
		BILI_STATS_MAX_BYTES,
		timeoutMs,
	);
	return { ok: stats.ok, timedOut: health.timedOut || stats.timedOut };
}

async function probeBiliInstance(
	host: string,
	port: number,
	timeoutMs = BILI_PROBE_TIMEOUT_MS,
	retryDelayMs = BILI_PROBE_RETRY_DELAY_MS,
): Promise<boolean> {
	const first = await probeBiliInstanceOnce(host, port, timeoutMs);
	if (first.ok) return true;
	// 仅在探活超时的情况下退避重试一次（应对 bili 主线程短暂事件循环阻塞）；连接拒绝或 401/404 直接返回
	if (!first.timedOut) return false;
	biliLog.warn("bili_probe_timeout_retry", { host, port, timeoutMs, retryDelayMs });
	if (retryDelayMs > 0) {
		await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
	}
	const second = await probeBiliInstanceOnce(host, port, timeoutMs);
	return second.ok;
}

interface ExternalBiliResolution {
	endpoint: BillionContextProxyEndpoint | null;
	checkedTargets: string[];
}

interface ProbeExternalBiliOptions {
	probePorts?: readonly number[];
	probeTimeoutMs?: number;
	retryDelayMs?: number;
}

async function resolveExternalBili(options?: ProbeExternalBiliOptions): Promise<ExternalBiliResolution> {
	const timeoutMs = options?.probeTimeoutMs ?? BILI_PROBE_TIMEOUT_MS;
	const retryDelayMs = options?.retryDelayMs ?? BILI_PROBE_RETRY_DELAY_MS;
	const rawUrl = process.env.PI_WEB_BILI_URL?.trim();
	if (rawUrl) {
		try {
			const u = new URL(rawUrl);
			const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
			const cloudCodeUrl = u.pathname.includes("/bili/")
				? rawUrl.replace(/\/+$/, "")
				: `${u.origin}/bili/${DEFAULT_CLOUD_CODE_UPSTREAM}`;
			// 显式指定 http 外部地址时同样探活 bili 实例，避免指向已停止实例时静默失败
			if (u.protocol === "http:") {
				const ok = await probeBiliInstance(u.hostname, port, timeoutMs, retryDelayMs);
				if (!ok) {
					return { endpoint: null, checkedTargets: [`${u.hostname}:${port}`] };
				}
			}
			return { endpoint: { port, cloudCodeUrl }, checkedTargets: [`${u.hostname}:${port}`] };
		} catch (err) {
			biliLog.warn("bili_url_invalid", {
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			return { endpoint: null, checkedTargets: [rawUrl] };
		}
	}
	const candidates: number[] = [];
	const envPort = Number(process.env.PI_WEB_BILI_PORT);
	if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
		candidates.push(envPort);
	}
	const ports = options?.probePorts ?? DEFAULT_EXTERNAL_BILI_PORTS;
	for (const port of ports) {
		if (!candidates.includes(port)) {
			candidates.push(port);
		}
	}
	for (const port of candidates) {
		if (await probeBiliInstance(DEFAULT_BILI_HOST, port, timeoutMs, retryDelayMs)) {
			return {
				endpoint: { port, cloudCodeUrl: buildCloudCodeUrl(port) },
				checkedTargets: candidates.map((p) => `${DEFAULT_BILI_HOST}:${p}`),
			};
		}
	}
	return { endpoint: null, checkedTargets: candidates.map((p) => `${DEFAULT_BILI_HOST}:${p}`) };
}

export function buildCloudCodeUrl(port: number, upstream = DEFAULT_CLOUD_CODE_UPSTREAM): string {
	return `http://${DEFAULT_BILI_HOST}:${port}/bili/${upstream}`;
}

/**
 * 为 pi 引擎的模型构造 bili 代理 baseUrl（/bili/<protocol>/<upstream>）；
 * 已带 /bili/ 或非 http(s) 地址时原样返回。
 */
export function buildBiliModelProxyUrl(port: number, api: string | undefined, baseUrl: string): string {
	const raw = String(baseUrl || "").trim();
	if (!raw || raw.includes("/bili/") || (!raw.startsWith("http://") && !raw.startsWith("https://"))) {
		return raw;
	}
	const proto =
		api === "anthropic-messages"
			? "anthropic"
			: api === "openai-responses" || api === "openai-codex-responses"
				? "responses"
				: api === "openai-completions"
					? "openai"
					: api === "google-generative-ai" || api === "google-gemini-cli" || api === "google-vertex"
						? "google"
						: "";
	return `http://${DEFAULT_BILI_HOST}:${port}/bili/${proto ? `${proto}/` : ""}${raw}`;
}

/**
 * 探测并复用运行中的外部 bili 代理（默认依次检查 18787/18788/8787）；
 * 探测不到时直接报错，不再兜底自启新的本地 bili 子进程，避免多实例冲突
 */
export async function ensureBillionContextProxyReady(
	options?: ProbeExternalBiliOptions,
): Promise<BillionContextProxyEndpoint> {
	const { endpoint, checkedTargets } = await resolveExternalBili(options);
	if (endpoint) {
		setExternalPort(endpoint.port);
		return endpoint;
	}
	setExternalPort(0);
	const targetList = checkedTargets.length > 0 ? checkedTargets.join(", ") : "无";
	const now = Date.now();
	if (now - lastUnavailableWarnAt >= 60_000) {
		lastUnavailableWarnAt = now;
		// 显式 URL 可能带凭据，日志里只保留主机与端口，避免凭据落盘
		const safeTargets = checkedTargets
			.map((target) => {
				if (!target.includes("://")) return target;
				try {
					const u = new URL(target);
					return u.port ? `${u.hostname}:${u.port}` : u.hostname;
				} catch {
					return "invalid-url";
				}
			})
			.join(", ");
		biliLog.warn("bili_proxy_unavailable", { checkedTargets: safeTargets });
	}
	throw new Error(
		`未探测到运行中的外部 bili 代理（已探测: ${targetList}）。请先启动外部 bili 服务，或在 pi-web-ui 设置中关闭 billion-context 开关。`,
	);
}

/**
 * 清理外部代理状态记录（不再管理自启子进程，保留导出以兼容服务退出清理路径）
 */
export async function stopBillionContextProxy(): Promise<void> {
	setExternalPort(0);
}

export function hasAnyActiveTrackedAgyTurn(): boolean {
	for (const driver of trackedDrivers) {
		if (driver?.hasActiveTurn?.()) return true;
	}
	return false;
}

/**
 * systemd 等无头服务环境缺少 SSH_CONNECTION / DISPLAY 时，agy CLI 无法读取无头 OAuth 凭证；
 * 显式补齐 SSH_CONNECTION 以允许 agy / agy acp 在无头模式下正常鉴权。
 */
export function withAgyHeadlessAuthEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	if (process.platform !== "win32" && !baseEnv.SSH_CONNECTION && !baseEnv.DISPLAY) {
		return { ...baseEnv, SSH_CONNECTION: "1" };
	}
	return { ...baseEnv };
}

/**
 * 根据当前开关状态解析启动 agy 所需的环境变量与代理标识
 */
export async function resolveAgyProxyEnv(): Promise<AgyProxyEnvResult> {
	const baseEnv: NodeJS.ProcessEnv = withAgyHeadlessAuthEnv({ ...process.env, NO_COLOR: "1" });
	if (!isBillionContextEnabled()) {
		// 开关关闭时强制移除父进程可能继承的 CLOUD_CODE_URL，确保 agy 直连上游不受外部环境污染
		delete baseEnv.CLOUD_CODE_URL;
		return { enabled: false, proxyKey: "", env: baseEnv };
	}
	const { cloudCodeUrl } = await ensureBillionContextProxyReady();
	return {
		enabled: true,
		proxyKey: cloudCodeUrl,
		env: {
			...baseEnv,
			CLOUD_CODE_URL: cloudCodeUrl,
			NO_PROXY: mergeLoopbackNoProxy(baseEnv.NO_PROXY),
			no_proxy: mergeLoopbackNoProxy(baseEnv.no_proxy),
		},
	};
}

/**
 * 运行期切换开关后同步代理与空闲驱动进程状态；正在流式生成的会话不强杀，待回合结束后自动收尾
 */
export async function syncBillionContextProxyState(enabled: boolean = isBillionContextEnabled()): Promise<void> {
	const activePort = externalPort;
	const targetProxyKey = enabled ? (activePort > 0 ? buildCloudCodeUrl(activePort) : "pending") : "";
	for (const driver of trackedDrivers) {
		if (!driver) continue;
		if (!driver.hasActiveTurn?.() && driver.getActiveProxyKey?.() !== targetProxyKey) {
			driver.stopPersistentProcess?.();
		}
	}
	if (enabled) {
		await ensureBillionContextProxyReady();
	} else if (!hasAnyActiveTrackedAgyTurn()) {
		await stopBillionContextProxy();
	}
}

export function maybeCleanupAfterAgyTurn(driver: BillionContextDriverHandle | null | undefined): void {
	if (isBillionContextEnabled()) return;
	if (driver && !driver.hasActiveTurn?.() && driver.getActiveProxyKey?.()) {
		driver.stopPersistentProcess?.();
	}
	if (!hasAnyActiveTrackedAgyTurn() && externalPort > 0) {
		void stopBillionContextProxy();
	}
}

export function getBillionContextProxyState(): BillionContextProxyState {
	return {
		enabled: isBillionContextEnabled(),
		running: externalPort > 0,
		reused: externalPort > 0,
		port: externalPort,
		pid: null,
	};
}

const DEFAULT_ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

/**
 * 解析当前机器安装的 bili MCP 脚本路径（dist/mcp.js），供 Claude Code 等客户端通过 stdio 挂载 bili 工具。
 */
export function resolveBiliMcpScript(): string | null {
	const bin = resolveBiliBinary();
	const candidates = new Set<string>();
	if (bin !== "bili" && existsSync(bin)) {
		try {
			const realBin = realpathSync(bin);
			candidates.add(path.join(path.dirname(realBin), "mcp.js"));
		} catch {}
		candidates.add(path.join(path.dirname(bin), "mcp.js"));
	}
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export interface ClaudeBillionContextEnvResult {
	enabled: boolean;
	port: number;
	env: NodeJS.ProcessEnv;
}

/**
 * 为 Claude Code / claude-agent-acp 注入 billion-context 代理环境变量：
 * 将 ANTHROPIC_BASE_URL 改写为 http://127.0.0.1:<port>/bili/anthropic/<upstream>，
 * 注入 DISABLE_AUTO_COMPACT=1 并保留回环直连 NO_PROXY；若探测失败则回退直连。
 */
export async function buildClaudeBillionContextEnv(baseEnv: NodeJS.ProcessEnv): Promise<ClaudeBillionContextEnvResult> {
	if (!isBillionContextEnabled()) {
		return { enabled: false, port: 0, env: baseEnv };
	}
	try {
		const endpoint = await ensureBillionContextProxyReady();
		const rawBaseUrl = String(baseEnv.ANTHROPIC_BASE_URL || "").trim() || DEFAULT_ANTHROPIC_UPSTREAM;
		const proxiedUrl = buildBiliModelProxyUrl(endpoint.port, "anthropic-messages", rawBaseUrl);
		return {
			enabled: true,
			port: endpoint.port,
			env: {
				...baseEnv,
				ANTHROPIC_BASE_URL: proxiedUrl,
				DISABLE_AUTO_COMPACT: "1",
				NO_PROXY: mergeLoopbackNoProxy(baseEnv.NO_PROXY ?? process.env.NO_PROXY),
				no_proxy: mergeLoopbackNoProxy(baseEnv.no_proxy ?? process.env.no_proxy),
			},
		};
	} catch (err) {
		console.warn(`[claude-bili] 探测 bili 代理失败，已回退直连：${err instanceof Error ? err.message : String(err)}`);
		biliLog.warn("bili_claude_fallback_direct", {
			error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
		});
		return { enabled: false, port: 0, env: baseEnv };
	}
}
