/**
 * pi-web-ui server entry.
 *
 * - Serves the built frontend (web/dist) in production; in dev, Vite serves it
 *   on :5173 and proxies /ws to this server.
 * - Exposes /api/health and a WebSocket endpoint at /ws carrying the chat
 *   protocol defined in protocol.ts.
 *
 * Env:
 *   PI_WEB_PORT     HTTP port (default 8788)
 *   PI_WEB_CWD      workspace the agent operates in (default: process.cwd())
 *   PI_WEB_DATA_DIR where per-client UI state is stored (client-state.json,
 *   default: <home>/.len). Chat sessions are NOT stored here — they live
 *   in the pi agent's global TUI session dir (~/.pi/agent/sessions/--<cwd>--/)
 *   via the SDK default, so this web UI, the dev instance, and the pi CLI/TUI
 *   all share one conversation list per project.
 *   PI_CODING_AGENT_DIR  pi config dir (auth/models/skills) — passed to the SDK
 */
// 必须排在所有 import 之前：先装上「Windows 不弹控制台」进程级开关，后面求值的模块
// （含 module 作用域里的 `promisify(execFile)` 捕获、插件里的 spawn）才都吃到它。
import "../shared/hide-console-windows.js";
import "./raw-fetch.js";
import { sleep } from "./async-utils.js";
import { createBotDraftStore, normalizeBotDraft } from "./device-center/bot-drafts.js";
import { createBotDraftRunner } from "./bot-draft-runner.js";
import { setAgentBotHost } from "./device-center/bot-creation-tool.js";
import { setBotChatHost } from "./device-center/bot-chat.js";
import { startBotMemoryMaintenance } from "./device-center/bot-memory-scheduler.js";
import { ALL_AGENT_TOOL_ENTRIES, effectiveDisabledAgentTools, isToolSupportedOnPlatform } from "./tool-manager.js";
import "./patch-remote-catalog.js";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { registerPromptTemplateRoutes } from "./prompt-templates.js";
import { createQuickAskRuntime, registerQuickAskRoutes } from "./quick-ask.js";
import { QuickAskError, readQuickAskHistoryConversation } from "./quick-ask-context.js";
import { SandboxManager } from "./sandbox-service.js";
import { registerSystemScreenshotRoutes } from "./system-screenshot.js";
import { registerEngineUpdateRoutes } from "./engine-update.js";
import { createServer, type IncomingMessage } from "node:http";
import { createEngineRuntime } from "./engine-runtime.js";
import { getQuickAskAcpDriver, type AgyAcpDriver } from "./universal/index.js";
import { createEngineFacade } from "./engine-facade.js";
import { createWsConnectionHandler } from "./boot/ws-connection.js";
import { createConnection } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";
import { resolveDataDir, setConfiguredDataDir } from "./data-dir.js";
import { createLogger, getLogFilePath, initLogger, installConsoleCapture, redactUrl } from "./logger.js";
import { initProviderProcessGovernance } from "./provider-processes.js";
import { startRuntimeHealthMonitor } from "./runtime-health-log.js";
import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { createMobilePushService } from "./mobile-push.js";
import { WebSocket, WebSocketServer } from "ws";
import { VERSION, getAgentDir } from "@earendil-works/pi-coding-agent";
import { sdkCopies, sdkOriginNote } from "./sdk-origin.js";
import { PROTOCOL_VERSION } from "./protocol-version.js";
import type { AgentService } from "./agent-service-daemon.js";
import { workspacePath } from "./files-service.js";
import {
	configureBillionContextManager,
	stopBillionContextProxy,
	syncBillionContextProxyState,
} from "./domains/billion-context-proxy.js";
import { ClientStateStore } from "./client-state.js";
import { scheduleBackgroundRestartResume } from "./domains/restart-resume.js";
import { flushTurnDiffs } from "./domains/turn-diff-store.js";
import { flushModelThinkingLevelWrites } from "./model-resolver.js";
import { flushSessionListIndexes } from "./session-list-index.js";
import { GlobalRunningRegistry } from "./domains/running-registry.js";
import { UnifiedSessionIndex } from "./unified-sessions.js";
import { bootstrapUnifiedSessionIndex } from "./unified-sessions-bootstrap.js";
import { WS_MAX_PAYLOAD_BYTES, uploadLimitBytes } from "./payload-limits.js";
import { isLoopbackHost } from "./host-guard.js";
import { flushAttachmentWrites, initAttachmentStore } from "./attachment-store.js";
import {
	makeWsUpgradeHandler,
	startWsHeartbeat,
	BROADCAST_BACKPRESSURE_MAX_BYTES,
} from "./routes/ws-upgrade-routes.js";
import { registerWebDistRoutes } from "./routes/assets-plugins-routes.js";
import { registerHttpCoreRoutes, readDevNoCacheSetting, createBuildId } from "./routes/http-core-routes.js";
import { createPluginBridge } from "./routes/plugin-bridge-routes.js";
import { startControlServer } from "./control-socket.js";
import { scheduleUploadCleanup } from "./uploads.js";
import { ensureWindowsBash, windowsBashDir } from "./ensure-bash.js";
import { augmentNodePath, augmentNodePathFromShell } from "./node-path.js";
import { isManaged } from "./managed.js";
import { launchOrigin, toServiceInfo } from "./launch-origin.js";
import { acquireKernelLock, formatLockDenied, releaseKernelLock } from "../shared/instance-lock.js";
import { buildKernelInfo, classifyKernelInstall, describeKernelInstall } from "./kernel-identity.js";
import { isTabAllowed, parseTabs } from "./tabs.js";
import { createOriginGuard } from "./domains/ws-origin-guard.js";
import { loadServerStrings } from "./locales.js";
import { PluginManager } from "./plugins.js";
import { PluginInstaller } from "./plugin-installer.js";
import { McpProjectRuntimeRegistry } from "./mcp-project-runtime.js";
import { installLocalDeviceCenter, requestDeviceHub } from "./device-center/local.js";
import { createGroupRouterRuntime } from "./device-center/group-router-runtime.js";
import { createGroupRouterWorker } from "./device-center/group-router-worker.js";
import { createDeviceConnector } from "./device-center/connector.js";
import { createDeviceRuntime } from "./device-center/runtime.js";
import { createLocalBotRegistry } from "./device-center/bots.js";
import { setDeviceCollabService } from "./device-center/collab-tool.js";
import { createDeviceDesktop } from "./device-center/desktop.js";
import { createDeviceLanAccess } from "./device-center/device-lan-access.js";
import { createRemoteTunnelManager, installRemoteAccessRoutes } from "./device-center/remote-tunnel.js";
import { isSelfAuthenticatedWebhook } from "./device-center/hub-webhooks.js";

import { SchedulerStore } from "./scheduler-tasks.js";
import { deliverScheduledRun, type SchedulerWakeReceipt } from "./scheduler-delivery.js";
import { BackgroundExecutorRegistry } from "./background-executors.js";
import { initHttpProxy } from "./http-proxy.js";
import { globalLspPool } from "./lsp-tool.js";
import { isTlsRequest } from "./auth-cookie.js";
import { configFilePath, loadServerFileConfig, saveServerFileConfig } from "./server-config.js";
import { setupGate } from "./setup-gate.js";
import { storageIntegritySnapshot } from "./versioned-doc.js";
import { formatStartupBannerLines } from "./startup-banner.js";
import { getAppVersion, getPkgRoot } from "./pkg-info.js";
import { RemoteSshService, setGlobalRemoteSshService } from "./remote-ssh-service.js";
import { CanvasOrchestrator } from "./canvas/canvas-orchestrator.js";
import { executeScheduledCanvas, validateScheduledCanvas } from "./canvas/canvas-scheduled-task.js";
import { setCanvasBroadcaster, setCanvasRuntime } from "./canvas/canvas-agent-tool.js";
import type { EngineId } from "./protocol.js";

for (const k of Object.keys(process.env)) {
	if (
		k === "npm_config_allow_scripts" ||
		k.startsWith("npm_config_") ||
		k.startsWith("npm_package_") ||
		k.startsWith("npm_lifecycle_")
	) {
		delete (process.env as Record<string, string | undefined>)[k];
	}
}

function cliFlag(name: string): string | undefined {
	const eq = `${name}=`;
	for (let i = 2; i < process.argv.length; i++) {
		const a = process.argv[i];
		if (a === name && i + 1 < process.argv.length) return process.argv[i + 1];
		if (a.startsWith(eq)) return a.slice(eq.length);
	}
	return undefined;
}

const CWD = resolve(cliFlag("--cwd") ?? process.env.PI_WEB_CWD ?? process.cwd());
// `--data-dir` 只是把覆盖值登记进单源（server/data-dir.ts），
// 其余子系统一律 resolveDataDir() 取同一份，避免 CLI 覆盖只对部分模块生效。
const cliDataDir = cliFlag("--data-dir");
if (cliDataDir?.trim()) setConfiguredDataDir(cliDataDir);
const DATA_DIR = resolveDataDir();
try {
	mkdirSync(DATA_DIR, { recursive: true });
} catch (err) {
	console.warn(`[data] 无法创建数据目录 ${DATA_DIR}: ${(err as Error).message}`);
}
initLogger({ dataDir: DATA_DIR });
installConsoleCapture();
const serverLog = createLogger("server");
let stopRuntimeHealthMonitor: (() => void) | null = null;
try {
	mkdirSync(CWD, { recursive: true });
} catch (err) {
	serverLog.warn("cwd_mkdir_failed", { cwd: CWD, err });
}
serverLog.info("server_init", { cwd: CWD, dataDir: DATA_DIR, logFile: getLogFilePath() });
const FILE_CFG = loadServerFileConfig(DATA_DIR);
const PORT = Number(cliFlag("--port") ?? process.env.PI_WEB_PORT ?? FILE_CFG.port ?? 8788);
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
	console.error(`无效端口: ${cliFlag("--port") ?? process.env.PI_WEB_PORT} (--port / PI_WEB_PORT)`);
	console.error(`Invalid port: ${cliFlag("--port") ?? process.env.PI_WEB_PORT} (--port / PI_WEB_PORT)`);
	process.exit(1);
}
try {
	if (resolve(CWD) === resolve(homedir())) {
		console.warn(
			`[ws] 工作区为用户主目录 ${CWD}：目录扫描可能因外部卷/同步盘挂载而长时间阻塞，` +
				`建议用 \`pi-web-ui server install --cwd <项目目录>\` 重装迁移。`,
		);
	}
} catch {}

const HOST = cliFlag("--host") ?? process.env.PI_WEB_HOST ?? FILE_CFG.host ?? "127.0.0.1";
const ALLOW_HOSTS = (process.env.PI_WEB_ALLOW_HOSTS ?? FILE_CFG.allowHosts ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
const ALLOW_ORIGINS = (process.env.PI_WEB_ALLOW_ORIGINS ?? FILE_CFG.allowOrigins ?? "")
	.split(",")
	.map((s) => s.trim().toLowerCase())
	.filter(Boolean);
let AUTH_TOKEN = (process.env.PI_WEB_TOKEN ?? FILE_CFG.token ?? "").trim();
// 仅在进程内存中存活的回环内部转发凭证，用于 P2P/LAN/中继隧道/任务执行器跳过严格 ALLOW_HOSTS 拦截。
const INTERNAL_LOOPBACK_TOKEN = randomBytes(32).toString("hex");

const ALLOW_INSECURE_NO_AUTH = /^(1|true|yes)$/i.test(
	process.env.PI_WEB_INSECURE_NO_AUTH ?? process.env.PI_WEB_ALLOW_INSECURE_NO_AUTH ?? "",
);

let autoGeneratedToken = "";
if (!isLoopbackHost(HOST) && !AUTH_TOKEN && !ALLOW_INSECURE_NO_AUTH) {
	autoGeneratedToken = randomBytes(24).toString("hex");
	AUTH_TOKEN = autoGeneratedToken;
	// issue #969：自动生成的口令不再进 stdout（日志/CI/截图都有它）。落到 0600 的配置文件，
	// 启动日志只提示路径；下次启动会作为持久口令读回，不再“重启即换、无人可知”。
	try {
		saveServerFileConfig(DATA_DIR, { ...FILE_CFG, token: autoGeneratedToken });
	} catch (error) {
		console.error(`[auth] 无法写入自动生成的口令：${(error as Error).message}`);
	}
}
const LOCALE_BASE_URL =
	process.env.PI_WEB_LOCALE_BASE_URL?.trim() || "https://raw.githubusercontent.com/xing-shuyin/pi-web-ui";
function appVersion(): string {
	return getAppVersion();
}
const SERVER_RUN_ID = randomUUID();
const SESSION_DIR_ROOT = join(getAgentDir(), "sessions");

const proxyInfo = initHttpProxy(getAgentDir());
if (proxyInfo.active) {
	console.log(`[proxy] Outbound HTTP proxy enabled: ${redactUrl(proxyInfo.proxyUrl ?? "")}`);
}

// node / npm 装在版本管理器（fnm / nvm-windows / Volta / Scoop）下时，目录只由交互式 shell 的
// profile 注入 PATH；本进程继承的 PATH 里没有它，`bash -c "npm run …"` 就是 127 —— 后台任务面板
// 的一键启动因此「全部闪退」，而 `bash -i` 终端正常。启动时补一次，所有子进程都跟着有。
const nodePathDirs = augmentNodePath();
if (nodePathDirs.length > 0) console.log(`[path] prepended node dirs: ${nodePathDirs.join(delimiter)}`);
// 还找不到 npm/node 时走机制层：抓一次交互式登录 shell 的真实环境（VS Code resolveShellEnv 同款）。
// 硬超时可用 PI_WEB_PATH_CAPTURE_TIMEOUT_MS（默认 1500ms，夹 200ms～10s）单独放宽。
const shellPath = await augmentNodePathFromShell();
if (shellPath.reason === "merged")
	console.log(
		`[path] interactive-shell capture: +${shellPath.added} entries (${shellPath.ms}ms, timeout ${shellPath.timeoutMs}ms)`,
	);
else if (shellPath.reason === "failed")
	console.log(
		`[path] interactive-shell capture failed after ${shellPath.ms}ms (timeout ${shellPath.timeoutMs}ms, PATH left as-is)`,
	);

if (process.platform === "win32") {
	process.env.PATH = `${windowsBashDir()}${delimiter}${process.env.PATH ?? ""}`;
	void ensureWindowsBash();
} else if (process.platform === "darwin") {
	const macPaths = [
		"/opt/homebrew/bin",
		"/usr/local/bin",
		join(homedir(), ".local", "bin"),
		join(homedir(), "Library", "pnpm"),
		join(homedir(), ".bun", "bin"),
		join(homedir(), ".local", "share", "fnm", "current", "bin"),
	];
	const fnmVersions = join(homedir(), ".local", "share", "fnm", "node-versions");
	if (existsSync(fnmVersions)) {
		try {
			for (const v of readdirSync(fnmVersions)) {
				macPaths.push(join(fnmVersions, v, "installation", "bin"));
			}
		} catch {}
	}
	const nvmVersions = join(homedir(), ".nvm", "versions", "node");
	if (existsSync(nvmVersions)) {
		try {
			for (const v of readdirSync(nvmVersions)) {
				macPaths.push(join(nvmVersions, v, "bin"));
			}
		} catch {}
	}
	const curParts = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const curSet = new Set(curParts);
	const toAdd = macPaths.filter((p) => existsSync(p) && !curSet.has(p));
	if (toAdd.length > 0) {
		process.env.PATH = `${toAdd.join(delimiter)}${delimiter}${process.env.PATH ?? ""}`;
	}
}

const app = express();
const deviceLanAccess = createDeviceLanAccess();
const mobilePush = createMobilePushService({ dataDir: DATA_DIR });
let tokenOk: (req: {
	headers: IncomingMessage["headers"];
	url?: string;
	socket?: { remoteAddress?: string };
}) => boolean = () => false;
const mobileOriginOptions = {
	tokenConfigured: () => Boolean(AUTH_TOKEN),
	authorize: (req: Parameters<typeof tokenOk>[0]) => tokenOk(req),
};
export { setupGate };

const pkgRoot = getPkgRoot();

// 核心 HTTP 管道（Host 校验 / 局域网访问 / CORS / 请求体 / 鉴权中间件 / 健康检查 / 核心路由）
// 统一抽离到 routes/http-core-routes.ts 挂载，index.ts 只保留服务装配。
({ tokenOk } = registerHttpCoreRoutes(app, {
	allowHosts: ALLOW_HOSTS,
	internalLoopbackToken: INTERNAL_LOOPBACK_TOKEN,
	getAuthToken: () => AUTH_TOKEN,
	deviceLanAccess,
	mobileOriginOptions,
	mobilePush,
	setupGate,
	dataDir: DATA_DIR,
	host: HOST,
	port: PORT,
	allowOrigins: ALLOW_ORIGINS,
	isTlsRequest,
	isSelfAuthenticatedWebhook,
	setAuthToken: (next) => {
		AUTH_TOKEN = next;
	},
	findProxyHit: (path) => pluginMgr.findProxy(path),
	handleSuperagentWebhook: (provider, req, res) =>
		pluginMgr.handleHttp("superagent", "POST", `/webhooks/${provider}`, req, res),
	getService: () => service,
	getPluginMgr: () => pluginMgr,
	getRemoteSshService: () => remoteSshService,
	resolveWorkspacePath: workspacePath,
	defaultCwd: CWD,
	getMaxUploadBytes: (clientId) =>
		(sharedStateStore.getSettingsSnapshot(clientId).folderUploadMaxMb ?? 32) * 1024 * 1024,
	getWorkspaceMaxUploadBytes: (clientId) =>
		uploadLimitBytes(sharedStateStore.getSettingsSnapshot(clientId), "workspace"),
	getChatUploadMaxBytes: (clientId) => uploadLimitBytes(sharedStateStore.getSettingsSnapshot(clientId), "chat"),
	isTerminalTabAllowed: () => isTabAllowed("terminal", TABS),
	pkgRoot,
	localeBaseUrl: LOCALE_BASE_URL,
	appVersion,
}));

const sharedStateStore = new ClientStateStore(join(DATA_DIR, "client-state.json"), { asyncPersist: true });
// 启动期先异步预热状态缓存，后续同步读取与 daemon/dsh 初始化直接命中缓存，避免事件循环上的同步读。
await sharedStateStore.warmUp();
const unifiedSessionIndex = new UnifiedSessionIndex(DATA_DIR);
const globalRunningRegistry = new GlobalRunningRegistry();
// 引擎运行时：白名单解析 / 默认引擎 / 客户端绑定 / 各引擎实例管理与公共挂钩（server/engine-runtime.ts）。
const engineRuntime = createEngineRuntime({
	cliEngineArg: cliFlag("--engine"),
	cwd: CWD,
	dataDir: DATA_DIR,
	sharedStateStore,
	runningRegistry: globalRunningRegistry,
});
const { ensureEngine, resolveClientEngine, setClientEngine, activeEngines, getEffectiveDefaultEngine } = engineRuntime;
unifiedSessionIndex.setUnreadBroadcaster((unreadKeys) => {
	const payload = JSON.stringify({ type: "unread_state", unreadKeys });
	for (const client of wss.clients) {
		if (client.readyState !== WebSocket.OPEN) continue;
		if (client.bufferedAmount > BROADCAST_BACKPRESSURE_MAX_BYTES) continue;
		try {
			client.send(payload);
		} catch {}
	}
});
unifiedSessionIndex.attachRunningRegistry(globalRunningRegistry);
void Promise.resolve(sharedStateStore.getRecentProjects("")).then((projs) =>
	bootstrapUnifiedSessionIndex(unifiedSessionIndex, {
		dataDir: DATA_DIR,
		agentDir: getAgentDir(),
		projectPaths: projs.map((p) => p.path),
	}),
);
configureBillionContextManager({
	isEnabled: () => Boolean(sharedStateStore.getSettingsSnapshot("").billionContextEnabled),
});
sharedStateStore.subscribeSettings((change) => {
	const prevEnabled = Boolean(change.before?.billionContextEnabled);
	const nextEnabled = Boolean(change.settings?.billionContextEnabled);
	if (prevEnabled !== nextEnabled) {
		void syncBillionContextProxyState(nextEnabled).catch((err: unknown) => {
			console.warn(`[billion-context] sync failed: ${(err as Error)?.message ?? err}`);
		});
	}
	const prevPiElsewhere = Boolean(change.before?.piElsewhereEnabled);
	const nextPiElsewhere = Boolean(change.settings?.piElsewhereEnabled);
	if (prevPiElsewhere !== nextPiElsewhere) {
		engineRuntime.getPiServiceInstance()?.refreshAllConversationLists?.();
	}
});
if (sharedStateStore.getSettingsSnapshot("").billionContextEnabled === true) {
	void syncBillionContextProxyState(true).catch((err: unknown) => {
		console.warn(`[billion-context] startup warmup failed: ${(err as Error)?.message ?? err}`);
	});
}
registerPromptTemplateRoutes(app, DATA_DIR);
registerSystemScreenshotRoutes(app);
registerEngineUpdateRoutes(app);
const quickAskSandboxes = new SandboxManager(DATA_DIR);
function pickReusableAgyAcpDriver(): AgyAcpDriver {
	const agyAcpSvc = engineRuntime.getAgyAcpServiceInstance();
	if (agyAcpSvc?.sessions) {
		let firstDriver: AgyAcpDriver | null = null;
		for (const sess of agyAcpSvc.sessions.values()) {
			const drv = (sess as unknown as { driver?: AgyAcpDriver })?.driver;
			if (drv?.id !== "agy-acp") continue;
			if (!firstDriver) firstDriver = drv;
			if (drv.hasLiveProcess()) {
				return drv;
			}
		}
		if (firstDriver) return firstDriver;
	}
	return getQuickAskAcpDriver();
}
registerQuickAskRoutes(app, {
	getSettings: () => sharedStateStore.getSettingsSnapshot(""),
	getRuntime: (signal) => createQuickAskRuntime(getAgentDir(), signal),
	listAgyAcpModels: async () => {
		const models = await pickReusableAgyAcpDriver().listModels();
		return models.map((m) => ({ provider: "agy-acp", id: m.id, label: m.name || m.id }));
	},
	completeWithAgyAcp: async (request, settings, modelSpec, signal, emit) => {
		const driver = getQuickAskAcpDriver();
		const slash = typeof modelSpec === "string" ? modelSpec.indexOf("/") : -1;
		const bare = slash >= 0 ? modelSpec.slice(slash + 1) : modelSpec || "default";
		const normalized =
			bare.startsWith("agy-acp/") || bare.startsWith("agy/") ? bare.slice(bare.indexOf("/") + 1) : bare;
		const reportedModel = normalized && normalized !== "default" ? `agy-acp/${normalized}` : "agy-acp/default";
		emit?.({ type: "start", model: reportedModel });
		try {
			return await driver.runEphemeralPrompt({
				messages: request.messages,
				model: normalized,
				thinkingLevel: settings.quickAskThinking,
				systemPrompt: settings.quickAskSystemPrompt,
				signal,
				onDelta: (delta) => emit?.({ type: "delta", text: delta }),
			});
		} catch (err) {
			if (err instanceof QuickAskError) throw err;
			throw new QuickAskError(502, err instanceof Error ? err.message : "Antigravity ACP quick ask failed");
		}
	},
	context: {
		getWorkspace: (clientId) => {
			const session = clientId ? service.get(clientId) : undefined;
			if (clientId && !session) throw new QuickAskError(404, "Reference client was not found");
			const cwd = session?.cwd ?? CWD;
			const sandbox = quickAskSandboxes.getByCwd(cwd);
			return { cwd, ...(sandbox ? { sandboxRoot: sandbox.path } : {}) };
		},
		readConversation: async (source, clientId, signal) => {
			const owner = source.owner ?? clientId;
			if (!owner) return readQuickAskHistoryConversation(source, signal);
			const session = service.get(owner);
			if (!session?.readQuickAskConversation) throw new QuickAskError(404, "Reference owner was not found");
			return session.readQuickAskConversation(source, signal);
		},
	},
});

const MANAGED = isManaged();
const ORIGIN = launchOrigin();
const SERVICE_INFO = toServiceInfo(ORIGIN);

/**
 * 内核身份与单实例约束（`docs/architecture-kernel.md`）：
 * 快照里的 uptime 基准 + 数据目录锁。锁被活进程占着就拒绝启动——
 * 会话转录 / plugin-data / schedules / 设备身份都是单写者语义，双内核无法正确合并。
 */
const KERNEL_STARTED_AT = Date.now();
/** 接力子进程的标记（外部编排换启新进程时置 `1`）。单源在这里：锁要先等老内核腾出来。 */
const RESTART_CHILD_ENV = "PI_WEB_RESTART_CHILD";
/** 接力子进程等老内核腾出「数据目录锁 + 端口」的窗口（与下面等端口那段同一个值）。 */
const HANDOFF_WAIT_MS = 20_000;

/**
 * 抢数据目录锁。
 * `PI_WEB_RESTART_CHILD=1` 的接力子进程是**故意**在老内核还活着时被拉起来的（外部编排先起
 * 新进程再让旧的退），所以这里要等它释放锁，而不是一开机就判死——否则 `restart-handoff-test`
 * 描的交接契约（新进程活下来、旧进程退出后接管端口）直接失效。
 */
async function acquireStartupLock(): Promise<ReturnType<typeof acquireKernelLock>> {
	const acquire = () =>
		acquireKernelLock({ dataDir: DATA_DIR, version: appVersion(), cwd: CWD, port: PORT, now: KERNEL_STARTED_AT });
	let lock = acquire();
	if (lock.state !== "denied" || process.env[RESTART_CHILD_ENV] !== "1") return lock;
	const deadline = Date.now() + HANDOFF_WAIT_MS;
	while (lock.state === "denied" && Date.now() < deadline) {
		await sleep(200);
		lock = acquire();
	}
	return lock;
}

const KERNEL_LOCK = await acquireStartupLock();
if (KERNEL_LOCK.state === "denied") {
	console.error("");
	console.error("  [FATAL] 已有内核占用这份数据目录，已拒绝启动。");
	for (const line of formatLockDenied(KERNEL_LOCK.holder, KERNEL_LOCK.path)) console.error(line);
	console.error("");
	process.exit(1);
}
if (KERNEL_LOCK.state === "held") {
	// 只挂 exit：SIGINT/SIGTERM 在别处已有处理器，它们走 process.exit 时也会触发这里。
	process.once("exit", () => releaseKernelLock(DATA_DIR));
	console.log(`[kernel] data dir lock held: ${KERNEL_LOCK.path}`);
}
void initProviderProcessGovernance(DATA_DIR);

/** `/api/health` 里的内核块：每次请求现算，uptime 才是活的。 */
function kernelInfo() {
	return buildKernelInfo({
		version: appVersion(),
		packageRoot: getPkgRoot(),
		protocol: PROTOCOL_VERSION,
		startedAt: KERNEL_STARTED_AT,
		now: Date.now(),
		supervisor: ORIGIN.supervisor,
		serviceName: ORIGIN.name ?? null,
		lock: KERNEL_LOCK.state === "disabled" ? "disabled" : "held",
	});
}
const TABS = parseTabs();

// /api/health 保留在入口：内核单源守卫要求它在此带 kernel 块（客户端据此判断常驻与否）。
app.get("/api/health", (_req, res) => {
	res.json({
		ok: true,
		piVersion: VERSION,
		piSdkCopies: sdkCopies(),
		engine: getEffectiveDefaultEngine(),
		instanceName: process.env.PI_WEB_INSTANCE_NAME?.trim() || undefined,
		faviconColor: process.env.PI_WEB_FAVICON_COLOR?.trim() || undefined,
		// 内核身份（客户端据此判断"关掉桌面壳后这个内核还在不在、归谁托管"）；免鉴权端点只给形态，不给 pid/路径。
		kernel: kernelInfo(),
		// 存储完整性：「文件存在但认不出」与「文件不存在」是两回事，但都不该只活在日志里（只给文件名与原因）。
		storage: storageIntegritySnapshot(),
		executors: backgroundExecutors.snapshotLive(),
		unhealthy: backgroundExecutors.unhealthy(),
	});
});

// 其余核心路由（原生 CLI 发现 / 文件传输 / 文件预览 / 主题与插件静态资源）已在
// registerHttpCoreRoutes（routes/http-core-routes.ts）内统一挂载。
const deviceDesktop = createDeviceDesktop({ app, dataDir: DATA_DIR, authorize: (req) => !AUTH_TOKEN || tokenOk(req) });
const remoteTunnel = createRemoteTunnelManager({
	dataDir: DATA_DIR,
	localOrigin: `http://127.0.0.1:${PORT}`,
	localAuthToken: AUTH_TOKEN,
	internalLoopbackToken: INTERNAL_LOOPBACK_TOKEN,
});
installRemoteAccessRoutes(app, {
	manager: remoteTunnel,
	authorize: (req) => !AUTH_TOKEN || tokenOk(req),
	allowOrigins: ALLOW_ORIGINS,
});
const deviceBots = await createLocalBotRegistry(DATA_DIR);
const deviceBotDrafts = createBotDraftStore(DATA_DIR);
const deviceCenter = await installLocalDeviceCenter({
	app,
	dataDir: DATA_DIR,
	bots: deviceBots,
	botDrafts: deviceBotDrafts,
	// 一句话建 Bot：一次模型调用产出草案，创建仍由人在面板上确认。
	// 模型/思考强度**每次现取**：设置 →「智能体」里可以单独指定，不指定则跟随本机默认模型。
	draftBotFromRequest: createBotDraftRunner({
		agentDir: getAgentDir(),
		cwd: process.env.PI_WEB_CWD ? process.env.PI_WEB_CWD : process.cwd(),
		model: () => {
			const settings = sharedStateStore.getSettingsSnapshot("");
			return settings.botDraftModel ?? sharedStateStore.getDefaultModel("pi");
		},
		thinking: () => sharedStateStore.getSettingsSnapshot("").botDraftThinking,
		allowedTools: new Set(
			ALL_AGENT_TOOL_ENTRIES.map((tool) => tool.name).filter((name) => isToolSupportedOnPlatform(name)),
		),
		create: (input, createdBy) => deviceBotDrafts.create(input, createdBy),
	}),
	allowHosts: ALLOW_HOSTS,
	// dev 的 Vite 代理（页面 origin ≠ 后端 Host）由这里显式放行；生产反向代理通常同源。
	allowOrigins: ALLOW_ORIGINS,
	lanAccess: deviceLanAccess,
	botCatalog: {
		defaultCwd: CWD,
		dataDir: DATA_DIR,
		models: async (signal) => {
			signal.throwIfAborted();
			const models = await (ensureEngine("pi") as AgentService).listGroupRouterModels(signal);
			signal.throwIfAborted();
			return models;
		},
		projects: () => sharedStateStore.getRecentProjects(""),
		defaultModel: () => sharedStateStore.getDefaultModel("pi"),
		defaultTools: () => {
			const disabled = new Set(effectiveDisabledAgentTools(sharedStateStore.getSettingsSnapshot("")));
			return ALL_AGENT_TOOL_ENTRIES.filter(
				(tool) => !disabled.has(tool.name) && isToolSupportedOnPlatform(tool.name),
			).map((tool) => tool.name);
		},
		peekMcpBridge: (cwd) => mcpProjects.peekBridge(cwd),
	},
	async connect(config, syncBots) {
		const localOrigin = `http://127.0.0.1:${PORT}`;
		const runtime = createDeviceRuntime({
			config,
			localOrigin,
			localAuthToken: AUTH_TOKEN,
			internalLoopbackToken: INTERNAL_LOOPBACK_TOKEN,
			dataDir: DATA_DIR,
			bots: deviceBots,
		});
		setDeviceCollabService(runtime.collabService);
		const connector = createDeviceConnector({
			hubUrl: config.hubUrl,
			deviceId: config.deviceId,
			credential: config.credential,
			localOrigin,
			localAuthToken: AUTH_TOKEN,
			internalLoopbackToken: INTERNAL_LOOPBACK_TOKEN,
			recovery: runtime.recovery,
			reportOutbox: runtime.reportOutbox,
			onTask: runtime.onTask,
			onSteer: (taskId, text) => runtime.steerTask(taskId, text),
			onInteractionAnswer: (answer) => runtime.answerTaskInteraction(answer.taskId, answer.attemptId, answer),
			onConnect: syncBots,
			onCommand: async (action, payload, signal) => {
				if (action === "group_router_models") {
					const models = await (ensureEngine("pi") as AgentService).listGroupRouterModels(signal);
					return {
						models: models.map((model) => ({
							...model,
							id: model.id.startsWith(`${model.provider}/`) ? model.id.slice(model.provider.length + 1) : model.id,
						})),
					};
				}
				return runtime.onCommand(action, payload, signal);
			},
			onDisconnect: () => {
				void runtime
					.onDisconnect()
					.catch(() => console.warn("[device-center] Task stop was not confirmed; project remains locked"));
			},
		});
		const routerAbort = new AbortController();
		const routerConfig = { ...config };
		const routerRuntime = createGroupRouterRuntime({
			getModelRuntime: (signal) => (ensureEngine("pi") as AgentService).getGroupRouterModelRuntime(signal),
		});
		const routerWorker = createGroupRouterWorker({
			request: (path, method, body) =>
				requestDeviceHub(routerConfig, path, method, body, { signal: routerAbort.signal }),
			run: (job, context, signal) => routerRuntime.runGroupRouter({ job, context, signal }),
		});
		routerWorker.start();
		return {
			isConnected: connector.isOnline,
			runtime,
			async close() {
				routerWorker.close();
				routerAbort.abort();
				setDeviceCollabService(undefined);
				connector.close();
				await runtime.close();
			},
		};
	},
});

// Bot 记忆的日常维护：24h 一轮，定时器按 ≤6h 分片（红线），进程退出不阻塞。
const botMemoryMaintenance = startBotMemoryMaintenance({
	dataDir: DATA_DIR,
	bots: deviceBots,
	onError: (botId, error) => console.warn(`[agent-bot] memory maintenance failed for ${botId}`, error),
});
void botMemoryMaintenance;

// 一句话创建：模型只能写草案，落库由人在界面确认（见 bot-drafts.ts 的批准语义）。
setBotChatHost({
	// 私聊 = 普通对话 + Bot 身份：会话创建/恢复时按 id 回到本机 Bot 注册表取当前配置。
	// 走 `list()` 而不是 `get()`：注册表是懒加载的（首次 list 才读盘），
	// `get()` 在加载前会给出 undefined，那会把"还没加载"误判成"Bot 不存在"。
	resolve: async (botId) => (await deviceBots.list()).find((bot) => bot.id === botId),
	dataDir: DATA_DIR,
	isBusy: (botId) => deviceBots.busy(botId),
	// 私聊回合与群任务共用同一把租约：同一 Bot 不并发（任务侧遇 BOT_BUSY 会有界等待）。
	acquireLease: (botId) => deviceBots.acquire(botId),
});

setAgentBotHost({
	draft: async (input) => {
		const allowed = new Set(ALL_AGENT_TOOL_ENTRIES.map((tool) => tool.name));
		return deviceBotDrafts.create(normalizeBotDraft(input, allowed, "model"), "model");
	},
	list: () => deviceBotDrafts.list(),
	cancel: (id) => deviceBotDrafts.discard(id),
});
const webDist = join(pkgRoot, "web", "dist");
const buildId = createBuildId(webDist);
registerWebDistRoutes(app, {
	pkgRoot,
	webDist,
	readDevNoCacheSetting: () => readDevNoCacheSetting(DATA_DIR),
	isRestartChild: Boolean(process.env[RESTART_CHILD_ENV]),
});

const httpServer = createServer(app);
const wss = new WebSocketServer({
	noServer: true,
	maxPayload: WS_MAX_PAYLOAD_BYTES,
	perMessageDeflate: { threshold: 16 * 1024 },
});

const originAllowed = createOriginGuard({
	allowHosts: ALLOW_HOSTS,
	allowOrigins: ALLOW_ORIGINS,
	hasAuthToken: () => Boolean(AUTH_TOKEN),
	mobileOriginOptions,
	internalLoopbackToken: INTERNAL_LOOPBACK_TOKEN,
});

// 设备中心（LAN 访问 / 远程桌面）的升级请求优先于插件代理：它们各自处理完就不再往下走。
const wsUpgradeGuard = {
	originAllowed,
	tokenOk: (req: Parameters<typeof tokenOk>[0]) => tokenOk(req),
	hasAuthToken: () => Boolean(AUTH_TOKEN),
	findProxy: (path: string) => pluginMgr.findProxy(path),
};
const wsUpgradeChain = makeWsUpgradeHandler(wss, wsUpgradeGuard);
httpServer.on("upgrade", (req, socket, head) => {
	if (deviceLanAccess.handleUpgrade(req, socket, head)) return;
	if (deviceDesktop.handleUpgrade(req, socket, head)) return;
	wsUpgradeChain(req, socket, head);
});

const heartbeatTimer = startWsHeartbeat(wss);

engineRuntime.ensureEngine(engineRuntime.getEffectiveDefaultEngine());
const service = createEngineFacade(engineRuntime);

initAttachmentStore(DATA_DIR);
loadServerStrings(DATA_DIR);
const pluginMgr = new PluginManager(DATA_DIR, CWD, join(pkgRoot, "plugins", "catalog.json"));
const pluginInstaller = new PluginInstaller({ dataDir: DATA_DIR, pkgRoot, managed: MANAGED });
/**
 * 后台执行者统一监管：监听端口后启动 `kind: "boot"` 的执行者（常驻插件、定时任务），
 * 60s 探针写入 /api/health。以前插件只能寄生在首个 WS attach 上，没人开页面就不上线。
 */
const backgroundExecutors = new BackgroundExecutorRegistry({
	log: (level, message) => {
		if (level === "error") console.error(`[background] ${message}`);
		else if (level === "warning") console.warn(`[background] ${message}`);
		else console.log(`[background] ${message}`);
	},
});
// 插件桥接：审批 / 授权 / DOM 同意 / 重载推送 + 宿主 provider + 引擎回调接线，统一由 routes 模块装配。
const pluginBridge = createPluginBridge({
	pluginMgr,
	wss,
	service,
	deviceCenter,
	mobilePush,
	backgroundExecutors,
	pluginInstaller,
	dataDir: DATA_DIR,
	getPiServiceInstance: () => engineRuntime.getPiServiceInstance(),
	activeEngines,
	ensurePi: () => ensureEngine("pi"),
	getMcpProjects: () => mcpProjects,
	getScheduler: () => scheduler,
	getScheduleQuit: () => scheduleQuit,
});
const {
	reloadPluginsAndPush,
	pushPluginGrants,
	pushPluginPermissions,
	findDomConsentById,
	confirmPluginInstallHelper,
	pendingPathRequests,
	pendingPermissionRequests,
	pendingDomConsents,
} = pluginBridge;

const remoteSshService = new RemoteSshService(DATA_DIR);
setGlobalRemoteSshService(remoteSshService);
pluginMgr.provideService("host", "remoteSsh", remoteSshService);

const canvasOrchestrator = new CanvasOrchestrator(CWD, DATA_DIR, (eng) => ensureEngine(eng));
setCanvasRuntime(canvasOrchestrator);
const broadcastCanvas: Parameters<CanvasOrchestrator["setBroadcaster"]>[0] = (msg) => {
	const payload = JSON.stringify(msg);
	for (const client of wss.clients) {
		if (client.readyState !== WebSocket.OPEN) continue;
		if (client.bufferedAmount > BROADCAST_BACKPRESSURE_MAX_BYTES) continue;
		try {
			client.send(payload);
		} catch {}
	}
};
setCanvasBroadcaster((msg) => broadcastCanvas(msg as never));
canvasOrchestrator.setBroadcaster((msg) => {
	const payload = JSON.stringify(msg);
	for (const client of wss.clients) {
		if (client.readyState !== WebSocket.OPEN) continue;
		if (client.bufferedAmount > BROADCAST_BACKPRESSURE_MAX_BYTES) continue;
		try {
			client.send(payload);
		} catch {}
	}
});

/**
 * 定时任务需要的引擎能力（只有这两个，而且是可选的）：有持有者就投，没持有者就后台跑。
 * 旧代码在这里完全按方法是否存在现场分支，于是四层回落长在了引导文件里、没有测试能覆盖。
 * 策略现在在 `scheduler-delivery.ts`，这里只负责接线。
 */
interface SchedulerWakeEngine {
	/** 目标对话的当前 cwd（材料跨 cwd 时先暂存到执行侧；缺失则退回 task.cwd） */
	getConversation?: (id: string) => { cwd?: string } | undefined;
	wakeConversation?: (
		id: string,
		text: string,
		opts?: { sessionFile?: string; cwd?: string; taskId?: string },
	) => Promise<SchedulerWakeReceipt>;
	chatFromScheduler?: (t: {
		id: string;
		name?: string;
		cwd: string;
		prompt: string;
		model?: string;
		thinkingLevel?: string;
	}) => Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }>;
}

const scheduler = new SchedulerStore(DATA_DIR, {
	validateTask: (task) => validateScheduledCanvas(DATA_DIR, task),
	executor: async (task) => {
		if (task.target === "canvas") {
			return executeScheduledCanvas(DATA_DIR, canvasOrchestrator, task);
		}
		const svc = ensureEngine("pi") as unknown as SchedulerWakeEngine;
		if (typeof svc.chatFromScheduler !== "function" && typeof svc.wakeConversation !== "function") {
			return { ok: false, error: "当前引擎不支持定时任务（仅标准 pi 引擎）" };
		}
		const result = await deliverScheduledRun(task, {
			// R7：执行侧真实 cwd（会话可能被切到别的工作区/工作树）
			runCwd: (t) => {
				const id = String(t.conversationId ?? "").trim();
				if (!id) return undefined;
				const cwd = svc.getConversation?.(id)?.cwd;
				return String(cwd ?? "").trim() || undefined;
			},
			wake: (o) =>
				svc.wakeConversation
					? svc.wakeConversation(o.conversationId, o.text, {
							...(o.sessionFile ? { sessionFile: o.sessionFile } : {}),
							cwd: o.cwd,
							taskId: o.taskId,
						})
					: Promise.resolve({ ok: false, error: "当前引擎不支持唤醒对话（仅标准 pi 引擎）" }),
			headless: (t) =>
				svc.chatFromScheduler
					? svc.chatFromScheduler({
							id: t.id,
							name: t.name,
							cwd: t.cwd,
							prompt: t.prompt,
							model: t.model,
							thinkingLevel: t.thinkingLevel,
						})
					: Promise.resolve({ ok: false, error: "当前引擎不支持后台执行定时任务" }),
			notice: (level, text, textEn) => pushNoticeToAll(level, text, textEn),
		});
		// 老任务只存了运行时 id：补录持久地址必须是「成功投递」的显式产物（issue #959）。
		// 不能用任意结果里的 sessionFile 反推：唤醒失败转无头执行时它也带着一个 sessionFile，
		// 那会把绑定永久改到无头会话上。
		const backfill = result.backfill;
		if (!String(task.sessionFile ?? "").trim() && backfill?.sessionFile) {
			try {
				scheduler.rebind(task.id, {
					sessionFile: backfill.sessionFile,
					conversationId: backfill.conversationId ?? "",
				});
			} catch {}
		}
		return result;
	},
	onChange: () => pushSchedulerTasks(),
	notify: (level, text, textEn) => pushNoticeToAll(level, text, textEn ?? text),
	onTaskRemoved: (taskId) => {
		const svc = engineRuntime.getPiServiceInstance() as unknown as {
			releaseSchedulerClient?: (id: string) => void;
		} | null;
		try {
			svc?.releaseSchedulerClient?.(taskId);
		} catch {}
	},
});
// 定时任务不再在模块顶层直接 start —— 由 backgroundExecutors 的 boot 阶段统一拉起，
// 这样它的启用时机、失败与健康快照和其它常驻执行者一致。
function pushSchedulerTasks(): void {
	try {
		const payload = JSON.stringify({ type: "scheduler_tasks", tasks: scheduler.list() });
		for (const client of wss.clients) {
			if (client.readyState !== WebSocket.OPEN) continue;
			if (client.bufferedAmount > BROADCAST_BACKPRESSURE_MAX_BYTES) continue;
			try {
				client.send(payload);
			} catch {}
		}
	} catch {}
}

function pushNoticeToAll(level: "info" | "warning" | "error", text: string, textEn: string): void {
	const payload = JSON.stringify({ type: "notice", level, text, textEn });
	for (const client of wss.clients) {
		if (client.readyState !== WebSocket.OPEN) continue;
		if (client.bufferedAmount > BROADCAST_BACKPRESSURE_MAX_BYTES) continue;
		try {
			client.send(payload);
		} catch {}
	}
}

const mcpProjects = new McpProjectRuntimeRegistry({
	dataDir: DATA_DIR,
	isProjectInUse: (cwd) => {
		const key = (value: string) => (process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value));
		return activeEngines().some((svc) => svc.mcpProjectCwds?.().some((project) => key(project) === key(cwd)));
	},
	agentDir: getAgentDir(),
	onToolsChanged: (cwd) => {
		service.applyPluginAgentTools();
		for (const svc of activeEngines()) svc.refreshMcpProject?.(cwd);
	},
	onNotice: (_cwd, level, text, textEn) => pushNoticeToAll(level, text, textEn),
});
engineRuntime.setMcpProjects(mcpProjects);
pluginMgr.mcpProjects = mcpProjects;
engineRuntime.setWireEngineHooks(pluginBridge.wireEngineHooks);
for (const s of activeEngines()) pluginBridge.wireEngineHooks(s);

// ── 后台执行者登记：所有「无客户端连接也该活着」的组件都在这里启动 ──
backgroundExecutors.register({
	id: "scheduler",
	kind: "boot",
	start: () => {
		scheduler.start();
	},
	health: () => {
		const tasks = scheduler.list();
		const enabled = tasks.filter((t) => t.enabled).length;
		return { ok: true, detail: `${tasks.length} task(s), ${enabled} enabled`, stats: { tasks: tasks.length, enabled } };
	},
});
pluginBridge.registerAlwaysOnExecutor();
// 插件宿主 provider（对话列表/搜索/写入、模型、中断、引导、LLM 直调）
// 已移入 createPluginBridge（routes/plugin-bridge-routes.ts）。

function scheduleQuit(): boolean {
	const isLaunchd = process.platform === "darwin" && process.ppid === 1;
	const isSystemd = process.platform === "linux" && !!process.env.INVOCATION_ID;
	const isWinWatchdog = ORIGIN.supervisor === "windows-watchdog";
	const inDocker = existsSync("/.dockerenv");
	if (isLaunchd || isSystemd || isWinWatchdog || inDocker) {
		setTimeout(() => {
			console.log("pi-web-ui:quit — shutting down (supervisor will restart)…");
			if (isSystemd) process.exit(3);
			void shutdown();
		}, 300);
		return true;
	}
	setTimeout(() => {
		console.log("pi-web-ui:quit — shutting down (restart to reload)…");
		void shutdown();
	}, 300);
	return true;
}
service.onQuit = scheduleQuit;

wss.on(
	"connection",
	createWsConnectionHandler({
		service,
		runtime: engineRuntime,
		pluginMgr,
		pluginInstaller,
		pluginBridge,
		scheduler,
		remoteSshService,
		canvasOrchestrator,
		sharedStateStore,
		unifiedSessionIndex,
		wss,
		dataDir: DATA_DIR,
		cwd: CWD,
		host: HOST,
		managed: MANAGED,
		tabs: TABS,
		originSupervisor: ORIGIN.supervisor,
		scheduleQuit,
		getAuthToken: () => AUTH_TOKEN,
		autoGeneratedToken,
		allowInsecureNoAuth: ALLOW_INSECURE_NO_AUTH,
		serverRunId: SERVER_RUN_ID,
		buildId,
		appVersion,
		serviceInfo: SERVICE_INFO,
	}),
);

if (process.env[RESTART_CHILD_ENV] === "1") {
	const deadline = Date.now() + 20_000;
	const portFree = () =>
		new Promise<boolean>((resolve) => {
			const sock = createConnection({ port: PORT, host: "127.0.0.1" });
			sock.once("connect", () => {
				sock.destroy();
				resolve(false);
			});
			sock.once("error", () => resolve(true));
			sock.setTimeout(500, () => {
				sock.destroy();
				resolve(false);
			});
		});
	while (Date.now() < deadline) {
		if (await portFree()) break;
		await sleep(300);
	}
}

httpServer.listen(PORT, HOST, () => {
	const sdkNote = sdkOriginNote(sdkCopies(), VERSION);
	// 只报口令来源，不报口令本体（issue #969）：stdout 会进日志、CI 与工单。
	const tokenSource = process.env.PI_WEB_TOKEN?.trim()
		? "env PI_WEB_TOKEN"
		: FILE_CFG.token?.trim()
			? `file ${configFilePath(DATA_DIR)}`
			: autoGeneratedToken
				? `generated → ${configFilePath(DATA_DIR)} (0600)`
				: "";
	serverLog.info("server_listen", {
		port: PORT,
		host: HOST,
		version: VERSION,
		cwd: CWD,
		dataDir: DATA_DIR,
		tokenSource,
		kernelLock: KERNEL_LOCK.state,
		buildId: buildId(),
	});
	stopRuntimeHealthMonitor = startRuntimeHealthMonitor({ getStats: () => ({ sockets: wss.clients.size }) });
	const bannerLines = formatStartupBannerLines({
		port: PORT,
		host: HOST,
		tokenSource,
		cwd: CWD,
		sessionDir: SESSION_DIR_ROOT,
		version: VERSION,
		sdkNote,
		kernelNote: [
			`v${appVersion()}`,
			describeKernelInstall(classifyKernelInstall(getPkgRoot())),
			ORIGIN.supervisor ?? "standalone",
			`lock ${KERNEL_LOCK.state}`,
		].join(" · "),
	});
	for (const line of bannerLines) {
		console.log(line);
	}
	if (autoGeneratedToken) {
		console.log("");
		console.log("  🛡️  零信任自愈保护已生效 (Zero-Trust Auto-Remediation)");
		console.log(`  检测到监听非回环地址且未配置口令，已生成访问口令并写入：`);
		console.log(`    ${configFilePath(DATA_DIR)}  (0600，仅属主可读)`);
		console.log(`  口令不再打印到日志（issue #969）。本机打开 /setup 可查看/重设；`);
		console.log(`  远程请用该文件里的口令登录，或直接设置 PI_WEB_TOKEN。`);
		console.log(`  若确实需要在局域网完全免密公开，可设置 PI_WEB_INSECURE_NO_AUTH=1 启动。`);
	} else if (!isLoopbackHost(HOST) && !AUTH_TOKEN && ALLOW_INSECURE_NO_AUTH) {
		const requireAuth = /^(1|true|yes)$/i.test(process.env.PI_WEB_REQUIRE_AUTH ?? "");
		if (requireAuth) {
			console.error("");
			console.error(
				`  [FATAL] PI_WEB_REQUIRE_AUTH is enabled, but server is bound to non-loopback host (${HOST}) without PI_WEB_TOKEN.`,
			);
			console.error("  Please set PI_WEB_TOKEN or bind to 127.0.0.1.");
			console.error("");
			process.exit(1);
		}
		console.warn("");
		console.warn("  ─────────────────────────────────────────────────────────────────────────────");
		console.warn(
			`  ⚠️  【安全告警】服务监听在非回环地址 (${HOST}:${PORT}) 且显式开启了全开放免密模式 (PI_WEB_INSECURE_NO_AUTH=1)！`,
		);
		console.warn("     局域网（或公网路由）任意设备均可在未授权状态下访问 Web 界面并执行系统命令！");
		console.warn("  ─────────────────────────────────────────────────────────────────────────────");
	}
	console.log("");
	// 无客户端连接也能跑的后台执行者（常驻插件 / 定时任务）：永不抛错、不阻断监听；
	// 周期性探针独立启动，不被单个慢 boot 执行者拖停（P3-10）。
	backgroundExecutors.startProbing();
	void backgroundExecutors
		.startAll()
		.then(() => backgroundExecutors.probe())
		.catch((err) => console.warn(`[background] start failed: ${(err as Error).message}`));
	// 若本机持久化开启了一键远程访问，启动后异步重连托管中继，不阻断主服务监听。
	void remoteTunnel.startIfEnabled();
	// 服务启动后自动在后台继续重启前正在运行中的全引擎会话（按原 clientId 挂载，原客户端重连无缝接回）。
	void scheduleBackgroundRestartResume({
		stateStore: sharedStateStore,
		ensureEngine: (engineId) => ensureEngine(engineId as EngineId),
		isQuiesced: () => service.isQuiesced(),
	}).catch((err) => console.warn(`[restart-resume] startup resume failed: ${(err as Error).message}`));
});

scheduleUploadCleanup();

// 插件市场目录预同步已移入 pluginBridge.startCatalogSync（routes/plugin-bridge-routes.ts）。
pluginBridge.startCatalogSync();

const stopControl = startControlServer({
	service,
	dataDir: DATA_DIR,
	port: PORT,
	authToken: () => AUTH_TOKEN,
});

const SHUTDOWN_FORCE_EXIT_MS = 5000;

let shuttingDown = false;
async function shutdown(signal: "SIGINT" | "SIGTERM" = "SIGINT"): Promise<void> {
	if (shuttingDown) {
		console.log("\n再次收到中断信号，强制退出…");
		process.exit(signal === "SIGTERM" ? 143 : 130);
	}
	shuttingDown = true;
	serverLog.info("shutdown_start", { signal });
	console.log("\nshutting down…");
	let disarmKiller: (() => void) | null = null;
	if (process.platform === "win32") {
		try {
			const { spawnChild } = await import("./spawn-child.js");
			const killer = spawnChild({
				cmd: "cmd.exe",
				args: [
					"/c",
					`timeout /t ${Math.ceil((SHUTDOWN_FORCE_EXIT_MS + 5000) / 1000)} /nobreak >nul && taskkill /F /T /PID ${process.pid}`,
				],
				stdio: "ignore",
			}).child;
			killer.unref();
			disarmKiller = () => {
				try {
					killer.kill();
				} catch {}
			};
		} catch {}
	}
	const forceExitTimer = setTimeout(() => {
		serverLog.error("shutdown_timeout", { timeoutMs: SHUTDOWN_FORCE_EXIT_MS });
		console.error("shutdown 超时仍未完成，强制退出…");
		process.exit(1);
	}, SHUTDOWN_FORCE_EXIT_MS);
	forceExitTimer.unref();
	let code = 0;
	// 分阶段计时：不改控制流，仅记录各子系统释放耗时便于定位关机卡顿
	const runStage = async (stage: string, fn: () => Promise<void> | void): Promise<void> => {
		const t0 = Date.now();
		await fn();
		serverLog.info("shutdown_stage", { stage, durMs: Date.now() - t0 });
	};
	try {
		// 在释放外围子系统（MCP/插件/LSP 等）之前第一时间落盘正在运行的会话，避免关机超时或子系统先断开导致漏记
		try {
			service.recordInterruptedRuns();
			await sharedStateStore.flush();
		} catch (err) {
			console.warn("[restart-resume] shutdown 预记录运行中会话失败:", err);
		}
		await runStage("heartbeat", () => clearInterval(heartbeatTimer));
		await runStage("runtime_health", () => {
			stopRuntimeHealthMonitor?.();
			stopRuntimeHealthMonitor = null;
		});
		await runStage("device_center", () => deviceCenter.close());
		await runStage("remote_tunnel", () => remoteTunnel.close());
		await runStage("device_desktop", () => deviceDesktop.close());
		await runStage("control_server", () => stopControl());
		await runStage("scheduler", () => scheduler.stop());
		await runStage("plugins", () => pluginMgr.dispose());
		await runStage("plugin_installer", () => pluginInstaller.dispose());
		await runStage("mcp_projects", () => mcpProjects.dispose());
		await runStage("lsp_pool", () => globalLspPool.shutdownAll());
		await runStage("service_dispose", () => service.disposeAll());
		// 轮次 diff 是排队落盘的：进程退出前等它们落地，否则最后几轮的改动卡片会丢（退出后无法重建）
		await runStage("flush_turn_diffs", () => flushTurnDiffs());
		await runStage("flush_model_thinking", () => flushModelThinkingLevelWrites());
		await runStage("flush_session_indexes", () => flushSessionListIndexes());
		// 附件（图片投影链）是排队异步落盘的：退出前等它们落地，避免最后一轮快照引用的附件缺失
		await runStage("flush_attachments", () => flushAttachmentWrites());
		await runStage("flush_state", () => sharedStateStore.flush());
		await runStage("billion_context_proxy", () => stopBillionContextProxy());
		await runStage("mobile_push", () => mobilePush.dispose());
		await runStage("ws_http_close", async () => {
			for (const ws of wss.clients) {
				try {
					ws.terminate();
				} catch {}
			}
			wss.close();
			httpServer.closeAllConnections();
			httpServer.close();
		});
	} catch (err) {
		code = 1;
		serverLog.error("shutdown_failed", { err });
		console.error("shutdown 释放资源时出错:", err);
	} finally {
		clearTimeout(forceExitTimer);
		disarmKiller?.();
		process.exit(code);
	}
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("unhandledRejection", (reason: unknown) => {
	serverLog.error("unhandled_rejection", { reason, pid: process.pid });
	console.error("[pi-web-ui] Unhandled Promise Rejection:", reason);
});
process.on("uncaughtException", (err: Error) => {
	serverLog.error("uncaught_exception", { err, pid: process.pid });
	console.error("[pi-web-ui] Uncaught Exception:", err);
});
