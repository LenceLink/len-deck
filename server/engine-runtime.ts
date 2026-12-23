/**
 * 引擎运行时（从 `server/index.ts` 抽离）：
 * 负责引擎白名单解析、默认引擎、客户端 → 引擎绑定，以及各引擎实例的懒加载与公共挂钩。
 *
 * 装配入口在 index.ts 创建运行时并把宿主依赖注入进来；本模块不反向依赖入口，
 * 引擎契约只从 `server/engine-service.ts` 取。
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultHiddenEngines } from "../shared/hidden-engines.js";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentService } from "./agent-service-daemon.js";
import type { ClientStateStore } from "./client-state.js";
import type { DshAgentService } from "./dsh/dsh-agent-service.js";
import type { McpProjectRuntimeRegistry } from "./mcp-project-runtime.js";
import { DurableAgentService } from "./durable/index.js";
import { ENGINE_IDS, isEngineId } from "./engine-catalog.js";
import { probeEngine } from "./engine-probe.js";
import type { DispatchSession, EngineService } from "./engine-service.js";
import type { GlobalRunningRegistry } from "./domains/running-registry.js";
import { MultiEngineBroker } from "./multi-engine.js";
import type { BgServer, EngineId, ServerMessage } from "./protocol.js";
import {
	UniversalAgentService,
	ClaudeAcpDriver,
	CodexAcpDriver,
	AgyNativeDriver,
	AgyAcpDriver,
	CodebuddyAcpDriver,
	QoderAcpDriver,
	CursorAcpDriver,
} from "./universal/index.js";
import type { UnifiedSessionIndex } from "./unified-sessions.js";

type PiEngineModule = typeof import("./agent-service-daemon.js");
type DshEngineModule = typeof import("./dsh/dsh-agent-service.js");

const nodeRequire = createRequire(import.meta.url);
let piEngineModule: PiEngineModule | null = null;
let dshEngineModule: DshEngineModule | null = null;
let sourceTsHookInstalled = false;

/**
 * 开发/测试态（vitest/tsx 直接运行 .ts 源码）没有编译产物 .js：
 * 注册一次同步模块钩子，把缺失的相对 .js 解析到同目录 .ts，并用 esbuild（devDependency）
 * 转译 TS（含参数属性等非擦除语法）后交给 Node 的 require(esm) 加载。
 * 生产构建产物为 .js，不会进入该分支。
 */
function installSourceTsHook(): void {
	if (sourceTsHookInstalled) return;
	const esbuild = nodeRequire("esbuild") as {
		transformSync: (input: string, options: { loader: "ts"; format: "esm"; target: string }) => { code: string };
	};
	registerHooks({
		resolve(specifier, context, nextResolve) {
			try {
				return nextResolve(specifier, context);
			} catch (error) {
				const code = (error as { code?: string }).code;
				if (
					(code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") &&
					specifier.startsWith(".") &&
					specifier.endsWith(".js") &&
					context.parentURL
				) {
					const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
					const tsUrl = new URL(tsSpecifier, context.parentURL);
					if (existsSync(fileURLToPath(tsUrl))) return { url: tsUrl.href, shortCircuit: true };
				}
				throw error;
			}
		},
		load(url, context, nextLoad) {
			if (url.startsWith("file:") && url.endsWith(".ts") && !url.includes("/node_modules/")) {
				const source = readFileSync(fileURLToPath(url), "utf8");
				const result = esbuild.transformSync(source, { loader: "ts", format: "esm", target: "node22" });
				return { format: "module", source: result.code, shortCircuit: true };
			}
			return nextLoad(url, context);
		},
	});
	// 仅在 esbuild 与 registerHooks 均成功后置位，避免首次失败后掩盖真实报错
	sourceTsHookInstalled = true;
}

/** 同步加载引擎模块：优先编译产物 .js，源码态回退 .ts；失败时携带模块名抛出。 */
function loadEngineModule<T>(relativeEntry: string, label: string): T {
	const jsUrl = new URL(relativeEntry, import.meta.url);
	if (existsSync(fileURLToPath(jsUrl))) {
		try {
			return nodeRequire(relativeEntry) as T;
		} catch (error) {
			throw new Error(`[engine-runtime] 加载 ${label} 引擎模块失败：${relativeEntry}`, { cause: error });
		}
	}
	const tsEntry = relativeEntry.replace(/\.js$/, ".ts");
	const tsUrl = new URL(tsEntry, import.meta.url);
	if (!existsSync(fileURLToPath(tsUrl))) {
		throw new Error(`[engine-runtime] 无法加载 ${label} 引擎模块：未找到 ${relativeEntry} 或 ${tsEntry}`);
	}
	installSourceTsHook();
	try {
		return nodeRequire(tsEntry) as T;
	} catch (error) {
		throw new Error(`[engine-runtime] 加载 ${label} 引擎模块失败：${tsEntry}`, { cause: error });
	}
}

function loadPiEngineModule(): PiEngineModule {
	if (!piEngineModule) piEngineModule = loadEngineModule<PiEngineModule>("./agent-service-daemon.js", "pi");
	return piEngineModule;
}

function loadDshEngineModule(): DshEngineModule {
	if (!dshEngineModule) dshEngineModule = loadEngineModule<DshEngineModule>("./dsh/dsh-agent-service.js", "dsh");
	return dshEngineModule;
}

export interface EngineRuntimeDeps {
	cliEngineArg: string | undefined;
	cwd: string;
	dataDir: string;
	sharedStateStore: ClientStateStore;
	runningRegistry: GlobalRunningRegistry;
}

export interface CreateClientBrokerOptions {
	clientId: string;
	send: (msg: ServerMessage) => void;
	sendShared: (msg: ServerMessage) => void;
	sessionIndex: UnifiedSessionIndex;
	buildReady: (engine: EngineId) => ServerMessage;
	onEngineChanged: (engine: EngineId) => void;
	onDefaultEngineSelected: (engine: EngineId) => void;
	onAfterActiveAttach: (engine: EngineId, cs: DispatchSession) => void;
}

export interface EngineRuntime {
	parseEngineId: (raw: string | undefined) => EngineId | undefined;
	getEffectiveDefaultEngine: () => EngineId;
	resolveClientEngine: (clientId: string) => EngineId;
	setClientEngine: (clientId: string, engine: EngineId) => void;
	forgetClientEngine: (clientId: string) => void;
	getClientEngine: (clientId: string) => EngineId | undefined;
	activeEngines: () => EngineService[];
	/** 返回已实例化的引擎实例及其 engine id（供跨引擎 Room 探测，不额外实例化引擎）。 */
	activeEngineEntries: () => Array<{ engine: EngineId; service: EngineService }>;
	noteSocketOpen: () => void;
	noteSocketClose: () => void;
	isQuiesced: () => boolean;
	quiesce: () => void;
	unquiesce: () => void;
	ensureEngine: (engine: EngineId) => EngineService;
	setWireEngineHooks: (hooks: (svc: EngineService) => void) => void;
	/** 注入 MCP 项目运行时；pi 引擎尚未加载时暂存，待其首次懒加载实例化时再注入。 */
	setMcpProjects: (mcpProjects: McpProjectRuntimeRegistry | null) => void;
	getPiServiceInstance: () => AgentService | null;
	getAgyAcpServiceInstance: () => UniversalAgentService | null;
	createClientBroker: (options: CreateClientBrokerOptions) => MultiEngineBroker;
}

export function createEngineRuntime(deps: EngineRuntimeDeps): EngineRuntime {
	const CWD = deps.cwd;
	const DATA_DIR = deps.dataDir;
	const sharedStateStore = deps.sharedStateStore;
	const globalRunningRegistry = deps.runningRegistry;
	const CLI_ENGINE_ARG = deps.cliEngineArg;

	let piServiceInstance: AgentService | null = null;
	let dshServiceInstance: DshAgentService | null = null;
	let claudeServiceInstance: UniversalAgentService | null = null;
	let codexServiceInstance: UniversalAgentService | null = null;
	let agyServiceInstance: UniversalAgentService | null = null;
	let agyAcpServiceInstance: UniversalAgentService | null = null;
	let agyQuickServiceInstance: UniversalAgentService | null = null;
	let agyQServiceInstance: UniversalAgentService | null = null;
	let codebuddyAcpServiceInstance: UniversalAgentService | null = null;
	let qoderAcpServiceInstance: UniversalAgentService | null = null;
	let cursorAcpServiceInstance: UniversalAgentService | null = null;
	let durableServiceInstance: DurableAgentService | null = null;
	let wireEngineHooks: ((svc: EngineService) => void) | null = null;
	let pendingMcpProjects: McpProjectRuntimeRegistry | null = null;
	let sharedSocketCount = 0;
	let sharedQuiesced = false;

	function parseEngineId(raw: string | undefined): EngineId | undefined {
		return isEngineId(raw) ? raw : undefined;
	}
	// 仅命令行 --engine 显式覆盖持久化偏好；设置中的默认引擎优先于环境变量 PI_WEB_ENGINE
	function getEffectiveDefaultEngine(): EngineId {
		return (
			parseEngineId(CLI_ENGINE_ARG) ??
			sharedStateStore.getDefaultEngine() ??
			parseEngineId(process.env.PI_WEB_ENGINE) ??
			"agy-acp"
		);
	}
	const clientEngines = new Map<string, EngineId>();

	function resolveClientEngine(clientId: string): EngineId {
		const mem = clientEngines.get(clientId);
		if (mem) return mem;
		if (!CLI_ENGINE_ARG) {
			const saved = sharedStateStore.getClientEngine(clientId);
			if (saved) {
				clientEngines.set(clientId, saved);
				return saved;
			}
		}
		const fallback = getEffectiveDefaultEngine();
		clientEngines.set(clientId, fallback);
		return fallback;
	}

	function setClientEngine(clientId: string, engine: EngineId): void {
		clientEngines.set(clientId, engine);
		sharedStateStore.saveClientEngine(clientId, engine);
	}

	function forgetClientEngine(clientId: string): void {
		clientEngines.delete(clientId);
	}

	function getClientEngine(clientId: string): EngineId | undefined {
		return clientEngines.get(clientId);
	}

	function noteSocketOpen(): void {
		sharedSocketCount++;
		for (const s of activeEngines()) s.noteSocketOpen();
	}

	function noteSocketClose(): void {
		sharedSocketCount = Math.max(0, sharedSocketCount - 1);
		for (const s of activeEngines()) s.noteSocketClose();
	}

	function isQuiesced(): boolean {
		return sharedQuiesced || activeEngines().some((s) => s.isQuiesced());
	}

	function quiesce(): void {
		sharedQuiesced = true;
		for (const s of activeEngines()) s.quiesce();
	}

	function unquiesce(): void {
		sharedQuiesced = false;
		for (const s of activeEngines()) s.unquiesce();
	}

	function activeEngines(): EngineService[] {
		return activeEngineEntries().map((entry) => entry.service);
	}

	function activeEngineEntries(): Array<{ engine: EngineId; service: EngineService }> {
		const list: Array<{ engine: EngineId; service: EngineService }> = [];
		if (piServiceInstance) list.push({ engine: "pi", service: piServiceInstance });
		if (dshServiceInstance) list.push({ engine: "dsh", service: dshServiceInstance });
		if (claudeServiceInstance) list.push({ engine: "claude", service: claudeServiceInstance });
		if (codexServiceInstance) list.push({ engine: "codex", service: codexServiceInstance });
		if (agyServiceInstance) list.push({ engine: "agy", service: agyServiceInstance });
		if (agyAcpServiceInstance) list.push({ engine: "agy-acp", service: agyAcpServiceInstance });
		if (agyQuickServiceInstance) list.push({ engine: "agy-quick", service: agyQuickServiceInstance });
		if (agyQServiceInstance) list.push({ engine: "agy-q", service: agyQServiceInstance });
		if (codebuddyAcpServiceInstance) list.push({ engine: "codebuddy-acp", service: codebuddyAcpServiceInstance });
		if (qoderAcpServiceInstance) list.push({ engine: "qoder-acp", service: qoderAcpServiceInstance });
		if (cursorAcpServiceInstance) list.push({ engine: "cursor-acp", service: cursorAcpServiceInstance });
		if (durableServiceInstance) list.push({ engine: "durable", service: durableServiceInstance });
		return list;
	}

	function wireRunningRegistryHooks(svc: EngineService, engine: EngineId): void {
		svc.onEngineConversations = (clientId, conversations) => {
			globalRunningRegistry.reportClientEngine(
				clientId,
				engine,
				conversations.map((c) => ({ ...c, engine })),
			);
		};
		svc.onEngineClientDisposed = (clientId) => {
			globalRunningRegistry.removeClient(clientId, engine);
		};
	}

	/** 同一底层 agy CLI 的引擎组（agy / agy-acp / agy-quick / agy-q）互通后台任务列表，切换模式不丢失观测 */
	function wireAgySiblingBgHooks(svc: UniversalAgentService, engine: "agy" | "agy-acp" | "agy-quick" | "agy-q"): void {
		const siblingInstances = (): UniversalAgentService[] => {
			const list: UniversalAgentService[] = [];
			if (engine !== "agy" && agyServiceInstance) list.push(agyServiceInstance);
			if (engine !== "agy-acp" && agyAcpServiceInstance) list.push(agyAcpServiceInstance);
			if (engine !== "agy-quick" && agyQuickServiceInstance) list.push(agyQuickServiceInstance);
			if (engine !== "agy-q" && agyQServiceInstance) list.push(agyQServiceInstance);
			return list;
		};
		svc.siblingBgTasksProvider = () => {
			const out: BgServer[] = [];
			for (const sib of siblingInstances()) {
				out.push(...sib.collectAllBgTasks());
			}
			return out;
		};
		svc.onBgTasksChanged = () => {
			for (const sib of siblingInstances()) {
				sib.refreshBgTasks();
			}
		};
	}

	function ensureEngine(engine: EngineId): EngineService {
		if (engine === "codex") {
			if (!codexServiceInstance) {
				codexServiceInstance = new UniversalAgentService({
					cwd: CWD,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					engine: "codex",
					driverFactory: (cwd) => new CodexAcpDriver(cwd, { agentDir: getAgentDir(), dataDir: DATA_DIR }),
				});
				for (let i = 0; i < sharedSocketCount; i++) codexServiceInstance.noteSocketOpen();
				if (sharedQuiesced) codexServiceInstance.quiesce();
				wireEngineHooks?.(codexServiceInstance);
				wireRunningRegistryHooks(codexServiceInstance, "codex");
			}
			return codexServiceInstance;
		}
		if (engine === "agy") {
			if (!agyServiceInstance) {
				agyServiceInstance = new UniversalAgentService({
					cwd: CWD,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					engine: "agy",
					driverFactory: (cwd) => new AgyNativeDriver(cwd, { agentDir: getAgentDir(), dataDir: DATA_DIR }),
				});
				for (let i = 0; i < sharedSocketCount; i++) agyServiceInstance.noteSocketOpen();
				if (sharedQuiesced) agyServiceInstance.quiesce();
				wireEngineHooks?.(agyServiceInstance);
				wireRunningRegistryHooks(agyServiceInstance, "agy");
				wireAgySiblingBgHooks(agyServiceInstance, "agy");
			}
			return agyServiceInstance;
		}
		if (engine === "agy-acp") {
			if (!agyAcpServiceInstance) {
				agyAcpServiceInstance = new UniversalAgentService({
					cwd: CWD,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					engine: "agy-acp",
					driverFactory: (cwd) => new AgyAcpDriver(cwd, { agentDir: getAgentDir(), dataDir: DATA_DIR }),
				});
				for (let i = 0; i < sharedSocketCount; i++) agyAcpServiceInstance.noteSocketOpen();
				if (sharedQuiesced) agyAcpServiceInstance.quiesce();
				wireEngineHooks?.(agyAcpServiceInstance);
				wireRunningRegistryHooks(agyAcpServiceInstance, "agy-acp");
				wireAgySiblingBgHooks(agyAcpServiceInstance, "agy-acp");
			}
			return agyAcpServiceInstance;
		}
		if (engine === "codebuddy-acp") {
			if (!codebuddyAcpServiceInstance) {
				codebuddyAcpServiceInstance = new UniversalAgentService({
					cwd: CWD,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					engine: "codebuddy-acp",
					driverFactory: (cwd) => new CodebuddyAcpDriver(cwd, { agentDir: getAgentDir(), dataDir: DATA_DIR }),
				});
				for (let i = 0; i < sharedSocketCount; i++) codebuddyAcpServiceInstance.noteSocketOpen();
				if (sharedQuiesced) codebuddyAcpServiceInstance.quiesce();
				wireEngineHooks?.(codebuddyAcpServiceInstance);
				wireRunningRegistryHooks(codebuddyAcpServiceInstance, "codebuddy-acp");
			}
			return codebuddyAcpServiceInstance;
		}
		if (engine === "qoder-acp") {
			if (!qoderAcpServiceInstance) {
				qoderAcpServiceInstance = new UniversalAgentService({
					cwd: CWD,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					engine: "qoder-acp",
					driverFactory: (cwd) => new QoderAcpDriver(cwd, { agentDir: getAgentDir(), dataDir: DATA_DIR }),
				});
				for (let i = 0; i < sharedSocketCount; i++) qoderAcpServiceInstance.noteSocketOpen();
				if (sharedQuiesced) qoderAcpServiceInstance.quiesce();
				wireEngineHooks?.(qoderAcpServiceInstance);
				wireRunningRegistryHooks(qoderAcpServiceInstance, "qoder-acp");
			}
			return qoderAcpServiceInstance;
		}
		if (engine === "cursor-acp") {
			if (!cursorAcpServiceInstance) {
				cursorAcpServiceInstance = new UniversalAgentService({
					cwd: CWD,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					engine: "cursor-acp",
					driverFactory: (cwd) => new CursorAcpDriver(cwd, { agentDir: getAgentDir(), dataDir: DATA_DIR }),
				});
				for (let i = 0; i < sharedSocketCount; i++) cursorAcpServiceInstance.noteSocketOpen();
				if (sharedQuiesced) cursorAcpServiceInstance.quiesce();
				wireEngineHooks?.(cursorAcpServiceInstance);
				wireRunningRegistryHooks(cursorAcpServiceInstance, "cursor-acp");
			}
			return cursorAcpServiceInstance;
		}
		if (engine === "agy-quick") {
			if (!agyQuickServiceInstance) {
				// agy-quick 优先默认加载至 ~/lbrain/mode/quick（兼容 Linux /root/lbrain/mode/quick 与 Windows C:\Users\<user>\lbrain\mode\quick），不存在时回退至 CWD
				const envQuickDir = process.env.PI_WEB_AGY_QUICK_CWD?.trim();
				const defaultQuickDir = join(homedir(), "lbrain", "mode", "quick");
				const agyQuickCwd =
					envQuickDir && existsSync(envQuickDir)
						? resolve(envQuickDir)
						: existsSync(defaultQuickDir)
							? defaultQuickDir
							: CWD;
				// agy-quick 以 --agent quick-ask 极简模式启动：若当前目录含 .agents/agents/quick-ask/agent.md 则优先加载，否则优先挂载 agyQuickCwd（若含自定义配置），最后回退至兜底零工具配置
				agyQuickServiceInstance = new UniversalAgentService({
					cwd: agyQuickCwd,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					engine: "agy-quick",
					driverFactory: (cwd) => {
						const fallbackQuickDir = existsSync(join(agyQuickCwd, ".agents", "agents", "quick-ask", "agent.md"))
							? agyQuickCwd
							: undefined;
						return new AgyAcpDriver(cwd, {
							extraArgs: ["--agent", "quick-ask"],
							quickAskDir: fallbackQuickDir,
						});
					},
				});
				for (let i = 0; i < sharedSocketCount; i++) agyQuickServiceInstance.noteSocketOpen();
				if (sharedQuiesced) agyQuickServiceInstance.quiesce();
				wireEngineHooks?.(agyQuickServiceInstance);
				wireRunningRegistryHooks(agyQuickServiceInstance, "agy-quick");
				wireAgySiblingBgHooks(agyQuickServiceInstance, "agy-quick");
			}
			return agyQuickServiceInstance;
		}
		if (engine === "agy-q") {
			if (!agyQServiceInstance) {
				// agy-q（原生内核极简模式）与 agy-quick 共享默认工作目录（~/lbrain/mode/quick），不存在时回退至 CWD
				const envQuickDir = process.env.PI_WEB_AGY_QUICK_CWD?.trim();
				const defaultQuickDir = join(homedir(), "lbrain", "mode", "quick");
				const agyQuickCwd =
					envQuickDir && existsSync(envQuickDir)
						? resolve(envQuickDir)
						: existsSync(defaultQuickDir)
							? defaultQuickDir
							: CWD;
				agyQServiceInstance = new UniversalAgentService({
					cwd: agyQuickCwd,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					engine: "agy-q",
					driverFactory: (cwd) => {
						const fallbackQuickDir = existsSync(join(agyQuickCwd, ".agents", "agents", "quick-ask", "agent.md"))
							? agyQuickCwd
							: undefined;
						return new AgyNativeDriver(cwd, {
							agentDir: getAgentDir(),
							dataDir: DATA_DIR,
							quickAskMode: true,
							quickAskFallbackDir: fallbackQuickDir,
						});
					},
				});
				for (let i = 0; i < sharedSocketCount; i++) agyQServiceInstance.noteSocketOpen();
				if (sharedQuiesced) agyQServiceInstance.quiesce();
				wireEngineHooks?.(agyQServiceInstance);
				wireRunningRegistryHooks(agyQServiceInstance, "agy-q");
				wireAgySiblingBgHooks(agyQServiceInstance, "agy-q");
			}
			return agyQServiceInstance;
		}
		if (engine === "durable") {
			if (!durableServiceInstance) {
				durableServiceInstance = new DurableAgentService({
					cwd: CWD,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
				});
				for (let i = 0; i < sharedSocketCount; i++) durableServiceInstance.noteSocketOpen();
				if (sharedQuiesced) durableServiceInstance.quiesce();
				wireEngineHooks?.(durableServiceInstance);
				wireRunningRegistryHooks(durableServiceInstance, "durable");
			}
			return durableServiceInstance;
		}
		if (engine === "claude") {
			if (!claudeServiceInstance) {
				claudeServiceInstance = new UniversalAgentService({
					cwd: CWD,
					dataDir: DATA_DIR,
					agentDir: getAgentDir(),
					stateStore: sharedStateStore,
					driverFactory: (cwd) => new ClaudeAcpDriver(cwd, { agentDir: getAgentDir(), dataDir: DATA_DIR }),
				});
				for (let i = 0; i < sharedSocketCount; i++) claudeServiceInstance.noteSocketOpen();
				if (sharedQuiesced) claudeServiceInstance.quiesce();
				wireEngineHooks?.(claudeServiceInstance);
				wireRunningRegistryHooks(claudeServiceInstance, "claude");
			}
			return claudeServiceInstance;
		}
		if (engine === "dsh") {
			if (!dshServiceInstance) {
				const dshModule = loadDshEngineModule();
				dshServiceInstance = new dshModule.DshAgentService(CWD, sharedStateStore, DATA_DIR, getAgentDir());
				for (let i = 0; i < sharedSocketCount; i++) dshServiceInstance.noteSocketOpen();
				if (sharedQuiesced) dshServiceInstance.quiesce();
				wireEngineHooks?.(dshServiceInstance);
				wireRunningRegistryHooks(dshServiceInstance, "dsh");
			}
			return dshServiceInstance;
		}
		if (!piServiceInstance) {
			const piModule = loadPiEngineModule();
			// pi 引擎懒加载完成后再注入启动期登记的 MCP 项目运行时（须在创建会话前生效）
			piModule.setPiMcpProjects(pendingMcpProjects);
			piServiceInstance = new piModule.AgentService(CWD, sharedStateStore);
			for (let i = 0; i < sharedSocketCount; i++) piServiceInstance.noteSocketOpen();
			if (sharedQuiesced) piServiceInstance.quiesce();
			wireEngineHooks?.(piServiceInstance);
			wireRunningRegistryHooks(piServiceInstance, "pi");
		}
		return piServiceInstance;
	}

	function setWireEngineHooks(hooks: (svc: EngineService) => void): void {
		wireEngineHooks = hooks;
	}

	function setMcpProjects(mcpProjects: McpProjectRuntimeRegistry | null): void {
		pendingMcpProjects = mcpProjects;
		// pi 已实例化则立即生效；未实例化时只暂存，绝不因此提前触发引擎模块加载
		if (piServiceInstance && piEngineModule) {
			piEngineModule.setPiMcpProjects(mcpProjects);
		}
	}

	function getPiServiceInstance(): AgentService | null {
		return piServiceInstance;
	}

	function getAgyAcpServiceInstance(): UniversalAgentService | null {
		return agyAcpServiceInstance;
	}

	function createClientBroker(options: CreateClientBrokerOptions): MultiEngineBroker {
		const cid = options.clientId;
		return new MultiEngineBroker({
			clientId: cid,
			initialEngine: resolveClientEngine(cid),
			allEngines: ENGINE_IDS,
			ensureEngine,
			probeEngine: (engine, force) => probeEngine(engine, force),
			getHiddenEngines: () => sharedStateStore.getSettingsSnapshot(cid).hiddenEngines ?? defaultHiddenEngines(),
			getDefaultEngine: () => sharedStateStore.getSettingsSnapshot(cid).defaultEngine,
			getRemovedProjects: () => sharedStateStore.getRemovedProjects(cid),
			send: options.send,
			sendShared: options.sendShared,
			sessionIndex: options.sessionIndex,
			activeEngineServices: () => activeEngineEntries(),
			runningRegistry: globalRunningRegistry,
			isPiElsewhereEnabled: () => Boolean(sharedStateStore.getSettingsSnapshot("").piElsewhereEnabled),
			buildReady: options.buildReady,
			onEngineChanged: options.onEngineChanged,
			onDefaultEngineSelected: options.onDefaultEngineSelected,
			onAfterActiveAttach: options.onAfterActiveAttach,
		});
	}

	return {
		parseEngineId,
		getEffectiveDefaultEngine,
		resolveClientEngine,
		setClientEngine,
		forgetClientEngine,
		getClientEngine,
		activeEngines,
		activeEngineEntries,
		noteSocketOpen,
		noteSocketClose,
		isQuiesced,
		quiesce,
		unquiesce,
		ensureEngine,
		setWireEngineHooks,
		setMcpProjects,
		getPiServiceInstance,
		getAgyAcpServiceInstance,
		createClientBroker,
	};
}
