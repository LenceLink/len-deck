import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

export const DEFAULT_CLOUD_CODE_UPSTREAM = "https://daily-cloudcode-pa.googleapis.com";
const DEFAULT_BILI_HOST = "127.0.0.1";
const DEFAULT_BILI_PORT = 18789;
/** 外部独立 bili 代理的默认探活端口顺序（命中首个健康实例即复用，不重复拉起子进程） */
export const DEFAULT_EXTERNAL_BILI_PORTS = [18787, 18788, 8787] as const;
const START_TIMEOUT_MS = 10_000;

export interface BillionContextManagerConfig {
	isEnabled?: () => boolean;
	isReviewAutoApprove?: () => boolean;
}

export interface BillionContextDriverHandle {
	hasActiveTurn?: () => boolean;
	getActiveProxyKey?: () => string;
	getActiveReviewAutoApprove?: () => boolean;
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

let proxyProcess: ChildProcess | null = null;
let proxyPort = 0;
let externalPort = 0;
let proxyLogsTail = "";
let startPromise: Promise<BillionContextProxyEndpoint> | null = null;
let stopPromise: Promise<void> | null = null;
let isReviewAutoApproveFn: () => boolean = () => false;

/**
 * 配置 billion-context 及 agy 审核模式开关读取函数（由服务端主入口注入）
 */
export function configureBillionContextManager({
	isEnabled,
	isReviewAutoApprove,
}: BillionContextManagerConfig = {}): void {
	if (typeof isEnabled === "function") {
		isEnabledFn = isEnabled;
	}
	if (typeof isReviewAutoApprove === "function") {
		isReviewAutoApproveFn = isReviewAutoApprove;
	}
}

/**
 * 判断设置中是否已启用 agy 审核模式自动通过（默认关闭）
 */
export function isAgyReviewAutoApproveEnabled(): boolean {
	try {
		return Boolean(isReviewAutoApproveFn());
	} catch {
		return false;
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

function resolveBiliLaunch(): { command: string; prefixArgs: string[]; shell: boolean } {
	const bin = resolveBiliBinary();
	// Windows 下直接通过 node 执行 JS 入口，避免 spawn .cmd 触发 ENOENT 或退出时残留孤儿进程
	if (/\.(mjs|cjs|js)$/i.test(bin)) {
		return { command: process.execPath, prefixArgs: [bin], shell: false };
	}
	return {
		command: bin,
		prefixArgs: [],
		shell: process.platform === "win32" && (/\.(cmd|bat)$/i.test(bin) || bin === "bili"),
	};
}

function tryBindPort(host: string, port: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.once("error", reject);
		srv.listen(port, host, () => {
			const addr = srv.address();
			const chosen = typeof addr === "object" && addr ? addr.port : port;
			srv.close(() => resolve(chosen));
		});
	});
}

async function allocateBiliPort(): Promise<number> {
	const envPort = Number(process.env.PI_WEB_BILI_PORT);
	const preferred = Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : DEFAULT_BILI_PORT;
	try {
		return await tryBindPort(DEFAULT_BILI_HOST, preferred);
	} catch {
		// 首选端口被占用时自动分配空闲回环端口，避免多实例冲突
		return await tryBindPort(DEFAULT_BILI_HOST, 0);
	}
}

function probeHttpReady(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const req = http.get({ host, port, path: "/", timeout: 800 }, (res) => {
			res.resume();
			resolve(true);
		});
		req.on("timeout", () => {
			req.destroy();
			resolve(false);
		});
		req.on("error", () => resolve(false));
	});
}

async function waitProxyHttpReady(proc: ChildProcess, host: string, port: number): Promise<void> {
	const deadline = Date.now() + START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (proxyProcess !== proc || proc.exitCode !== null || proc.killed) {
			throw new Error(
				`bili 代理提前退出 (code ${proc.exitCode ?? "?"})${proxyLogsTail ? `: ${proxyLogsTail.trim()}` : ""}`,
			);
		}
		if (await probeHttpReady(host, port)) {
			return;
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`等待 bili 代理在 ${host}:${port} 就绪超时${proxyLogsTail ? `: ${proxyLogsTail.trim()}` : ""}`);
}

function probeBiliStats(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const req = http.get({ host, port, path: "/__bili/stats", timeout: 500 }, (res) => {
			if (res.statusCode !== 200) {
				res.resume();
				resolve(false);
				return;
			}
			let body = "";
			res.on("data", (chunk: Buffer | string) => {
				if (body.length < 65536) {
					body += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
				}
			});
			res.on("end", () => {
				try {
					const parsed = JSON.parse(body) as { sessions?: unknown };
					resolve(Boolean(parsed && Array.isArray(parsed.sessions)));
				} catch {
					resolve(false);
				}
			});
		});
		req.on("timeout", () => {
			req.destroy();
			resolve(false);
		});
		req.on("error", () => resolve(false));
	});
}

async function resolveExternalBili(): Promise<BillionContextProxyEndpoint | null> {
	const rawUrl = process.env.PI_WEB_BILI_URL?.trim();
	if (rawUrl) {
		try {
			const u = new URL(rawUrl);
			const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
			const cloudCodeUrl = u.pathname.includes("/bili/")
				? rawUrl.replace(/\/+$/, "")
				: `${u.origin}/bili/${DEFAULT_CLOUD_CODE_UPSTREAM}`;
			return { port, cloudCodeUrl };
		} catch {}
	}
	const candidates: number[] = [];
	const envPort = Number(process.env.PI_WEB_BILI_PORT);
	if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
		candidates.push(envPort);
	}
	for (const port of DEFAULT_EXTERNAL_BILI_PORTS) {
		if (!candidates.includes(port)) {
			candidates.push(port);
		}
	}
	for (const port of candidates) {
		if (await probeBiliStats(DEFAULT_BILI_HOST, port)) {
			return { port, cloudCodeUrl: buildCloudCodeUrl(port) };
		}
	}
	return null;
}

export function buildCloudCodeUrl(port: number, upstream = DEFAULT_CLOUD_CODE_UPSTREAM): string {
	return `http://${DEFAULT_BILI_HOST}:${port}/bili/${upstream}`;
}

/**
 * 确保共享本地 bili 代理进程已启动并可接收请求；若本机已有外部 bili（18787/18788/8787）则优先复用
 */
export async function ensureBillionContextProxyReady(): Promise<BillionContextProxyEndpoint> {
	if (stopPromise) {
		await stopPromise.catch(() => {});
	}
	const ext = await resolveExternalBili();
	if (ext) {
		externalPort = ext.port;
		return ext;
	}
	externalPort = 0;
	if (proxyProcess && proxyProcess.exitCode === null && !proxyProcess.killed && proxyPort > 0) {
		if (await probeHttpReady(DEFAULT_BILI_HOST, proxyPort)) {
			return { port: proxyPort, cloudCodeUrl: buildCloudCodeUrl(proxyPort) };
		}
	}
	if (startPromise) {
		return startPromise;
	}
	startPromise = (async (): Promise<BillionContextProxyEndpoint> => {
		if (proxyProcess && proxyProcess.exitCode === null && !proxyProcess.killed) {
			await stopBillionContextProxy();
		}
		const port = await allocateBiliPort();
		const launch = resolveBiliLaunch();
		proxyLogsTail = "";
		const proc = spawn(
			launch.command,
			[...launch.prefixArgs, "start", "--host", DEFAULT_BILI_HOST, "--port", String(port), "--no-auto-update"],
			{
				env: { ...process.env, NO_COLOR: "1" },
				detached: false,
				shell: launch.shell,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		proxyProcess = proc;
		proxyPort = port;
		const appendLog = (chunk: Buffer | string) => {
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
			proxyLogsTail = (proxyLogsTail + text).slice(-2000);
		};
		proc.stdout?.on("data", appendLog);
		proc.stderr?.on("data", appendLog);
		const spawnErr = new Promise<never>((_, reject) => {
			proc.once("error", (err) => {
				if (proxyProcess === proc) {
					proxyProcess = null;
					proxyPort = 0;
				}
				reject(new Error(`启动 bili 失败 (${err.message})，请确认已安装 billion-context`));
			});
		});
		proc.once("close", () => {
			if (proxyProcess === proc) {
				proxyProcess = null;
				proxyPort = 0;
			}
		});
		try {
			await Promise.race([waitProxyHttpReady(proc, DEFAULT_BILI_HOST, port), spawnErr]);
			return { port, cloudCodeUrl: buildCloudCodeUrl(port) };
		} catch (err) {
			if (proxyProcess === proc) {
				await stopBillionContextProxy().catch(() => {});
			}
			throw err;
		}
	})().finally(() => {
		startPromise = null;
	});
	return startPromise;
}

/**
 * 停止共享本地 bili 代理进程
 */
export async function stopBillionContextProxy(): Promise<void> {
	if (stopPromise) return stopPromise;
	const proc = proxyProcess;
	proxyProcess = null;
	proxyPort = 0;
	externalPort = 0;
	if (!proc || proc.exitCode !== null || proc.killed) return;
	stopPromise = new Promise<void>((resolve) => {
		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(forceTimer);
			resolve();
		};
		const forceTimer = setTimeout(() => {
			try {
				if (proc.exitCode === null) proc.kill("SIGKILL");
			} catch {}
			done();
		}, 2000);
		forceTimer.unref?.();
		proc.once("close", done);
		try {
			proc.kill("SIGTERM");
		} catch {
			done();
		}
	}).finally(() => {
		stopPromise = null;
	});
	return stopPromise;
}

export function hasAnyActiveTrackedAgyTurn(): boolean {
	for (const driver of trackedDrivers) {
		if (driver?.hasActiveTurn?.()) return true;
	}
	return false;
}

/**
 * 根据当前开关状态解析启动 agy 所需的环境变量与代理标识
 */
export async function resolveAgyProxyEnv(): Promise<AgyProxyEnvResult> {
	const baseEnv: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
	if (!isBillionContextEnabled()) {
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
	const activePort = externalPort || proxyPort;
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

export function syncAgyReviewAutoApproveState(): void {
	const targetReview = isAgyReviewAutoApproveEnabled();
	for (const driver of trackedDrivers) {
		if (!driver) continue;
		if (
			!driver.hasActiveTurn?.() &&
			typeof driver.getActiveReviewAutoApprove === "function" &&
			driver.getActiveReviewAutoApprove() !== targetReview
		) {
			driver.stopPersistentProcess?.();
		}
	}
}

/**
 * 当某路 agy 回合结束且用户此前已关闭开关时，顺便清理不再需要的代理与旧环境变量进程
 */
export function maybeCleanupAfterAgyTurn(driver: BillionContextDriverHandle | null | undefined): void {
	if (
		driver &&
		!driver.hasActiveTurn?.() &&
		typeof driver.getActiveReviewAutoApprove === "function" &&
		driver.getActiveReviewAutoApprove() !== isAgyReviewAutoApproveEnabled()
	) {
		driver.stopPersistentProcess?.();
	}
	if (isBillionContextEnabled()) return;
	if (driver && !driver.hasActiveTurn?.() && driver.getActiveProxyKey?.()) {
		driver.stopPersistentProcess?.();
	}
	if (!hasAnyActiveTrackedAgyTurn() && proxyProcess) {
		void stopBillionContextProxy();
	}
}

export function getBillionContextProxyState(): BillionContextProxyState {
	const selfRunning = Boolean(proxyProcess && proxyProcess.exitCode === null && !proxyProcess.killed);
	return {
		enabled: isBillionContextEnabled(),
		running: selfRunning || externalPort > 0,
		reused: externalPort > 0,
		port: externalPort || proxyPort,
		pid: proxyProcess?.pid ?? null,
	};
}
