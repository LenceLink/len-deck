/**
 * 引擎运行时（从 `server/index.ts` 抽离）：
 * 负责引擎白名单解析、默认引擎、客户端 → 引擎绑定，以及各引擎实例的懒加载与公共挂钩。
 *
 * 装配入口在 index.ts 创建运行时并把宿主依赖注入进来；本模块不反向依赖入口，
 * 引擎契约只从 `server/engine-service.ts` 取。
 */
import { existsSync } from "node:fs";
import { defaultHiddenEngines } from "../shared/hidden-engines.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { AgentService } from "./agent-service-daemon.js";
import type { ClientStateStore } from "./client-state.js";
import { DshAgentService } from "./dsh/dsh-agent-service.js";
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
} from "./universal/index.js";
import type { UnifiedSessionIndex } from "./unified-sessions.js";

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
	let durableServiceInstance: DurableAgentService | null = null;
	let wireEngineHooks: ((svc: EngineService) => void) | null = null;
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
				dshServiceInstance = new DshAgentService(CWD, sharedStateStore, DATA_DIR, getAgentDir());
				for (let i = 0; i < sharedSocketCount; i++) dshServiceInstance.noteSocketOpen();
				if (sharedQuiesced) dshServiceInstance.quiesce();
				wireEngineHooks?.(dshServiceInstance);
				wireRunningRegistryHooks(dshServiceInstance, "dsh");
			}
			return dshServiceInstance;
		}
		if (!piServiceInstance) {
			piServiceInstance = new AgentService(CWD, sharedStateStore);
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
		getPiServiceInstance,
		getAgyAcpServiceInstance,
		createClientBroker,
	};
}
