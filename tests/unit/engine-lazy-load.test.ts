/**
 * 引擎懒加载守卫：
 * 1. 启动链路（index / engine-runtime / engine-facade / ws-hello-dispatch）不得再对 pi/dsh 引擎模块做顶层值导入；
 * 2. 引擎运行时在未触发 pi/dsh 时不得加载其模块，且 `ensureEngine("pi"|"dsh")` 与 `setMcpProjects` 能同步懒加载并生效。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ClientStateStore } from "../../server/client-state.js";
import { GlobalRunningRegistry } from "../../server/domains/running-registry.js";
import { createEngineRuntime } from "../../server/engine-runtime.js";
import { McpProjectRuntimeRegistry } from "../../server/mcp-project-runtime.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const STARTUP_FILES = [
	"server/index.ts",
	"server/engine-runtime.ts",
	"server/engine-facade.ts",
	"server/boot/ws-hello-dispatch.ts",
];
const LAZY_ENGINE_SPECIFIER = /(?:^|\/)(?:agent-service|agent-service-daemon|dsh-agent-service)\.(?:js|ts)$/;

/** 提取源码中的顶层值 import/export 说明符（排除 `import type` / `export type`）。 */
function valueImportSpecifiers(source: string): string[] {
	const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
	const specifiers: string[] = [];
	const fromRe = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?[^;]*?\sfrom\s+["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(fromRe)) {
		if (!match[1]) specifiers.push(match[2]);
	}
	const sideEffectRe = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(sideEffectRe)) specifiers.push(match[1]);
	return specifiers;
}

/** 当前进程原生 require 缓存里已加载的 pi/dsh 引擎模块路径。 */
function loadedEngineModulePaths(): string[] {
	const req = createRequire(import.meta.url);
	return Object.keys(req.cache).filter((path) => LAZY_ENGINE_SPECIFIER.test(path));
}

describe("引擎懒加载", () => {
	it("启动链路不再顶层值导入 agent-service / agent-service-daemon / dsh-agent-service", () => {
		const offenders: string[] = [];
		for (const rel of STARTUP_FILES) {
			const source = readFileSync(join(ROOT, rel), "utf8");
			for (const specifier of valueImportSpecifiers(source)) {
				if (LAZY_ENGINE_SPECIFIER.test(specifier)) offenders.push(`${rel} -> ${specifier}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	it("未触发 pi/dsh 时不加载其模块，触发后同步懒加载并注入 mcpProjects", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "len-deck-engine-lazy-"));
		const stateStore = new ClientStateStore(join(tmp, "client-state.json"));
		const runtime = createEngineRuntime({
			cliEngineArg: undefined,
			cwd: tmp,
			dataDir: tmp,
			sharedStateStore: stateStore,
			runningRegistry: new GlobalRunningRegistry(),
		});
		const registries: McpProjectRuntimeRegistry[] = [];
		try {
			// 只初始化 claude / agy：不得加载 pi / dsh 引擎模块
			runtime.ensureEngine("claude");
			runtime.ensureEngine("agy");
			expect(runtime.activeEngineEntries().map((entry) => entry.engine)).toEqual(["claude", "agy"]);
			expect(runtime.getPiServiceInstance()).toBeNull();
			expect(loadedEngineModulePaths()).toEqual([]);

			// 记录待注入的 MCP 运行时本身不得触发 pi 模块加载
			const firstMcp = new McpProjectRuntimeRegistry({
				dataDir: tmp,
				agentDir: tmp,
				isProjectInUse: () => false,
				onToolsChanged: () => {},
				onNotice: () => {},
				log: () => {},
			});
			registries.push(firstMcp);
			runtime.setMcpProjects(firstMcp);
			expect(runtime.getPiServiceInstance()).toBeNull();
			expect(loadedEngineModulePaths()).toEqual([]);

			// 首次 ensureEngine("pi") 同步加载模块并注入启动期登记的 MCP 运行时
			const piService = runtime.ensureEngine("pi");
			expect(runtime.getPiServiceInstance()).toBe(piService);
			expect(typeof piService.dismissConversation).toBe("function");
			expect(runtime.ensureEngine("pi")).toBe(piService);
			expect(loadedEngineModulePaths().some((path) => path.endsWith("agent-service-daemon.ts"))).toBe(true);

			// 通过同一份原生模块缓存读取 ClientSession，确认静态注入已生效
			const req = createRequire(import.meta.url);
			const agentServiceModule = req("../../server/agent-service.js") as {
				ClientSession: { mcpProjects: McpProjectRuntimeRegistry | null };
			};
			expect(agentServiceModule.ClientSession.mcpProjects).toBe(firstMcp);

			// pi 已实例化后再调用 setMcpProjects 应立即生效
			const secondMcp = new McpProjectRuntimeRegistry({
				dataDir: tmp,
				agentDir: tmp,
				isProjectInUse: () => false,
				onToolsChanged: () => {},
				onNotice: () => {},
				log: () => {},
			});
			registries.push(secondMcp);
			runtime.setMcpProjects(secondMcp);
			expect(agentServiceModule.ClientSession.mcpProjects).toBe(secondMcp);

			// dsh 同样按需同步加载
			const dshService = runtime.ensureEngine("dsh");
			expect(runtime.ensureEngine("dsh")).toBe(dshService);
			expect(runtime.activeEngineEntries().map((entry) => entry.engine)).toEqual(["pi", "dsh", "claude", "agy"]);
			expect(loadedEngineModulePaths().some((path) => path.endsWith("dsh-agent-service.ts"))).toBe(true);
		} finally {
			for (const svc of runtime.activeEngines()) await svc.disposeAll();
			for (const registry of registries) await registry.dispose();
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
