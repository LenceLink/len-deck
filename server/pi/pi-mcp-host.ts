/**
 * Layer 1：Pi 引擎 MCP 宿主与项目注册表协作者。
 *
 * 将原本挂在 `ClientSession.mcpProjects` 的静态状态收口到此模块，并支持按实例注入
 * `McpProjectRuntimeRegistry`（未注入时回退进程级默认注册表，向后兼容 `ClientSession.mcpProjects`）。
 */

import { watch } from "node:fs";
import { dirname } from "node:path";
import {
	deleteEngineMcpServer,
	listAllEnginesMcpServers,
	saveEngineMcpServer,
	toggleEngineMcpServer,
} from "../domains/engine-mcp-config.js";
import type { McpManageToolHost } from "../mcp-agent-tool.js";
import type { McpBridge } from "../mcp-bridge.js";
import {
	checkMcpServer,
	deleteMcpServer as deleteMcpServerFile,
	getGlobalMcpPath,
	getProjectMcpPath,
	installMcpServer,
	listAllMcpServers,
} from "../mcp-manager.js";
import { McpOAuthUi } from "../mcp-oauth-ui.js";
import type { McpProjectRuntimeRegistry } from "../mcp-project-runtime.js";
import type { ClientMessage, McpEngineId, McpScope, ServerMessage, UiMcpServer } from "./pi-client-state.js";

/** 进程级默认 MCP 项目注册表（供 `ClientSession.mcpProjects` getter/setter 兼容代理） */
let defaultPiMcpProjects: McpProjectRuntimeRegistry | null = null;

export function getDefaultPiMcpProjects(): McpProjectRuntimeRegistry | null {
	return defaultPiMcpProjects;
}

export function setDefaultPiMcpProjects(registry: McpProjectRuntimeRegistry | null): void {
	defaultPiMcpProjects = registry;
}

export interface PiMcpHostDeps {
	agentDir: string;
	dataDir: string;
	getCwd: () => string;
	isDisposed: () => boolean;
	emit: (msg: ServerMessage) => void;
	pushSettings: () => void;
	refreshPluginTools: () => void;
	listConversationCwds: () => string[];
	/** 可选注入独立注册表（单测隔离用）；省略时回退进程级默认注册表 */
	mcpProjects?: McpProjectRuntimeRegistry | null;
}

export class PiMcpHost {
	private readonly mcpOAuthUi = new McpOAuthUi();
	private mcpInventoryWatchers: ReturnType<typeof watch>[] = [];
	private mcpInventoryWatchKey: string | null = null;
	private mcpInventoryDirtyTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly deps: PiMcpHostDeps) {}

	/** 获取当前生效的 MCP 注册表（优先实例注入，否则回退进程默认） */
	get registry(): McpProjectRuntimeRegistry | null {
		return this.deps.mcpProjects !== undefined ? this.deps.mcpProjects : defaultPiMcpProjects;
	}

	getBridge(cwd: string): McpBridge | undefined {
		return this.registry?.getBridge(cwd);
	}

	retain(cwd: string): (() => void) | undefined {
		return this.registry?.retain(cwd);
	}

	async prepare(cwd: string): Promise<void> {
		await this.registry?.prepare(cwd);
	}

	mcpProjectCwds(): string[] {
		return [...new Set(this.deps.listConversationCwds())];
	}

	listMcpServers(cwd = this.deps.getCwd()): {
		servers: UiMcpServer[];
		globalPath: string;
		projectPath: string;
		agyConfigPath: string;
	} {
		return listAllEnginesMcpServers({
			agentDir: this.deps.agentDir,
			cwd,
			dataDir: this.deps.dataDir,
			bridge: this.registry?.getBridge(cwd),
		});
	}

	async handleMcpOAuth(
		msg: Extract<
			ClientMessage,
			{ type: "mcp_oauth_start" | "mcp_oauth_finish" | "mcp_oauth_status" | "mcp_oauth_cancel" }
		>,
	): Promise<void> {
		const cwd = this.deps.getCwd();
		await this.mcpOAuthUi.handle(msg, {
			cwd,
			agentDir: this.deps.agentDir,
			resolveServer: (name, scope) =>
				this.listMcpServers(cwd).servers.find(
					(server) => (server.engine ?? "pi") === "pi" && server.name === name && server.scope === scope,
				)?.url,
			reload: async (capturedCwd) => {
				await this.registry?.reload(capturedCwd, "global");
				if (!this.deps.isDisposed()) {
					this.broadcastMcpServers();
					this.deps.pushSettings();
				}
			},
			send: (message) => this.deps.emit(message),
		});
	}

	async saveMcpServer(server: UiMcpServer, prevName?: string, prevScope?: McpScope): Promise<void> {
		const cwd = this.deps.getCwd();
		const targetEngine: McpEngineId = server.engine ?? "pi";
		const res = await saveEngineMcpServer({
			engine: targetEngine,
			agentDir: this.deps.agentDir,
			cwd,
			dataDir: this.deps.dataDir,
			server,
			prevName,
			prevScope,
		});
		if (!res.ok) {
			this.deps.emit({
				type: "notice",
				level: "error",
				text: res.error || "保存 MCP 服务器失败",
				textEn: res.error || "Failed to save MCP server",
			});
			return;
		}
		if (targetEngine === "pi") {
			await this.registry?.reload(cwd, server.scope === "global" || prevScope === "global" ? "global" : "project");
		}
		this.broadcastMcpServers();
		this.deps.pushSettings();
	}

	async deleteMcpServer(name: string, scope: McpScope, engine?: McpEngineId): Promise<void> {
		const cwd = this.deps.getCwd();
		const targetEngine: McpEngineId = engine ?? "pi";
		const res = await deleteEngineMcpServer({
			engine: targetEngine,
			agentDir: this.deps.agentDir,
			cwd,
			dataDir: this.deps.dataDir,
			name,
			scope,
		});
		if (!res.ok) {
			this.deps.emit({
				type: "notice",
				level: "error",
				text: res.error || "删除 MCP 服务器失败",
				textEn: res.error || "Failed to delete MCP server",
			});
			return;
		}
		if (targetEngine === "pi") {
			await this.registry?.reload(cwd, scope);
		}
		this.broadcastMcpServers();
		this.deps.pushSettings();
	}

	async toggleMcpServer(name: string, scope: McpScope, enabled: boolean, engine?: McpEngineId): Promise<void> {
		const cwd = this.deps.getCwd();
		const targetEngine: McpEngineId = engine ?? "pi";
		const res = await toggleEngineMcpServer({
			engine: targetEngine,
			agentDir: this.deps.agentDir,
			cwd,
			dataDir: this.deps.dataDir,
			name,
			scope,
			enabled,
		});
		if (!res.ok) {
			this.deps.emit({
				type: "notice",
				level: "error",
				text: res.error || "切换 MCP 服务器状态失败",
				textEn: res.error || "Failed to toggle MCP server",
			});
			return;
		}
		if (targetEngine === "pi") {
			await this.registry?.reload(cwd, scope);
		}
		this.broadcastMcpServers();
		this.deps.pushSettings();
	}

	async reloadMcp(engine?: McpEngineId): Promise<void> {
		const cwd = this.deps.getCwd();
		if ((engine ?? "pi") === "pi") {
			await this.registry?.reload(cwd, "global");
		}
		this.broadcastMcpServers();
		this.deps.pushSettings();
		this.deps.emit({
			type: "notice",
			level: "info",
			text: engine === "agy" ? "已刷新 agy MCP 配置" : "已重新加载所有 MCP 服务器",
			textEn: engine === "agy" ? "Refreshed agy MCP config" : "Reloaded all MCP servers",
		});
	}

	broadcastMcpServers(): void {
		const data = this.listMcpServers();
		this.deps.emit({
			type: "mcp_servers",
			servers: data.servers,
			globalConfigPath: data.globalPath,
			projectConfigPath: data.projectPath,
			agyConfigPath: data.agyConfigPath,
		});
		this.deps.emit({ type: "extension_inventory_changed" });
	}

	/** 监听 global/project mcp.json（防抖通知 extension_inventory_changed），只读不触发 reload */
	watchMcpInventory(): void {
		try {
			const globalPath = getGlobalMcpPath(this.deps.agentDir, this.deps.dataDir);
			const projectPath = getProjectMcpPath(this.deps.getCwd());
			const key = `${globalPath}\n${projectPath}`;
			if (this.mcpInventoryWatchKey === key && this.mcpInventoryWatchers.length > 0) return;
			this.unwatchMcpInventory();
			this.mcpInventoryWatchKey = key;
			const dirs = new Set<string>();
			try {
				dirs.add(dirname(globalPath));
			} catch {}
			try {
				dirs.add(dirname(projectPath));
			} catch {}
			for (const dir of dirs) {
				try {
					const w = watch(dir, { persistent: false }, (_event, filename) => {
						if (typeof filename === "string" && filename !== "mcp.json") return;
						if (this.deps.isDisposed() || this.mcpInventoryDirtyTimer) return;
						this.mcpInventoryDirtyTimer = setTimeout(() => {
							this.mcpInventoryDirtyTimer = null;
							if (!this.deps.isDisposed()) this.deps.emit({ type: "extension_inventory_changed" });
						}, 600);
					});
					w.on("error", () => this.unwatchMcpInventory());
					this.mcpInventoryWatchers.push(w);
				} catch {}
			}
		} catch {
			this.unwatchMcpInventory();
		}
	}

	unwatchMcpInventory(): void {
		for (const w of this.mcpInventoryWatchers) {
			try {
				w.close();
			} catch {}
		}
		this.mcpInventoryWatchers = [];
		this.mcpInventoryWatchKey = null;
		if (this.mcpInventoryDirtyTimer) {
			clearTimeout(this.mcpInventoryDirtyTimer);
			this.mcpInventoryDirtyTimer = null;
		}
	}

	/** 释放 OAuth UI 与文件监听资源 */
	dispose(): void {
		this.unwatchMcpInventory();
		this.mcpOAuthUi.dispose();
	}

	mcpManageToolHost(cwd: string): McpManageToolHost {
		return {
			listServers: () =>
				listAllMcpServers({
					agentDir: this.deps.agentDir,
					cwd,
					dataDir: this.deps.dataDir,
					bridge: this.registry?.getBridge(cwd),
				}),
			checkServer: (query: string) =>
				checkMcpServer({
					agentDir: this.deps.agentDir,
					cwd,
					dataDir: this.deps.dataDir,
					bridge: this.registry?.getBridge(cwd),
					query,
				}),
			installServer: async (spec) => {
				await this.registry?.prepare(cwd);
				const res = await installMcpServer({
					agentDir: this.deps.agentDir,
					cwd,
					dataDir: this.deps.dataDir,
					spec,
				});
				if (res.ok) {
					await this.registry?.reload(cwd, res.scope ?? "project");
					const server = listAllMcpServers({
						agentDir: this.deps.agentDir,
						cwd,
						dataDir: this.deps.dataDir,
						bridge: this.registry?.getBridge(cwd),
					}).servers.find((s) => s.name === res.name && s.scope === res.scope);
					if (server) Object.assign(res, { server, status: server.status, tools: server.tools, error: server.error });
					this.deps.refreshPluginTools();
					this.broadcastMcpServers();
					this.deps.pushSettings();
				}
				return res;
			},
			removeServer: async (name: string, scope?: McpScope) => {
				const targetScope: McpScope =
					scope ??
					(checkMcpServer({
						agentDir: this.deps.agentDir,
						cwd,
						dataDir: this.deps.dataDir,
						bridge: this.registry?.getBridge(cwd),
						query: name,
					}).server?.scope ||
						"project");
				const res = await deleteMcpServerFile({
					agentDir: this.deps.agentDir,
					cwd,
					dataDir: this.deps.dataDir,
					name,
					scope: targetScope,
				});
				if (res.ok) {
					await this.registry?.reload(cwd, targetScope);
					this.deps.refreshPluginTools();
					this.broadcastMcpServers();
					this.deps.pushSettings();
				}
				return res;
			},
			reloadServers: async () => {
				await this.registry?.reload(cwd, "global");
				this.deps.refreshPluginTools();
				this.broadcastMcpServers();
				this.deps.pushSettings();
				return listAllMcpServers({
					agentDir: this.deps.agentDir,
					cwd,
					dataDir: this.deps.dataDir,
					bridge: this.registry?.getBridge(cwd),
				});
			},
		};
	}
}
