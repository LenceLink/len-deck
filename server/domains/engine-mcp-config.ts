/**
 * 跨引擎 MCP 配置管理领域服务（pi + agy）。
 *
 * - pi 引擎沿用 `mcp-manager.ts`（`~/.pi/agent/mcp.json` 与 `<cwd>/.pi/mcp.json`）。
 * - agy 引擎读写原生 `~/.gemini/config/mcp_config.json`（保留未知字段、使用 `serverUrl` 与 `disabled`）。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeAtomic } from "../atomic-file.js";
import type { McpBridge } from "../mcp-bridge.js";
import {
	deleteMcpServer as deletePiMcpServer,
	isValidMcpServerName,
	listAllMcpServers,
	saveMcpServer as savePiMcpServer,
	toggleMcpServer as togglePiMcpServer,
} from "../mcp-manager.js";
import type { McpEngineId, McpScope, ServerMessage, UiMcpServer } from "../protocol.js";

export interface MultiEngineMcpListResult {
	servers: UiMcpServer[];
	globalPath: string;
	projectPath: string;
	agyConfigPath: string;
}

export interface McpMutationResult {
	ok: boolean;
	error?: string;
}

function isRecord(value: unknown): value is Record<string, any> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 获取 agy 原生 MCP 配置文件路径 */
export function getAgyMcpConfigPath(): string {
	return join(homedir(), ".gemini", "config", "mcp_config.json");
}

function readAgyRawConfig(filePath = getAgyMcpConfigPath()): Record<string, unknown> {
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf8"));
		if (!isRecord(raw)) throw new Error("agy MCP 配置必须是 JSON 对象");
		if (
			raw.mcpServers !== undefined &&
			(!isRecord(raw.mcpServers) || Object.values(raw.mcpServers).some((v) => !isRecord(v)))
		) {
			throw new Error("agy MCP 配置 mcpServers 格式无效");
		}
		return raw;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

async function writeAgyRawConfig(filePath: string, raw: Record<string, unknown>): Promise<void> {
	await writeAtomic(filePath, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600, fsync: true });
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
	if (!isRecord(value)) return undefined;
	const entries = Object.entries(value)
		.filter(([, v]) => v !== undefined && v !== null)
		.map(([k, v]) => [k, String(v)] as const);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** 读取 agy 原生 MCP 服务器清单（配置态，由 agy CLI 托管运行） */
export function readAgyMcpServers(filePath = getAgyMcpConfigPath()): UiMcpServer[] {
	try {
		const raw = readAgyRawConfig(filePath);
		const map = isRecord(raw.mcpServers) ? raw.mcpServers : {};
		const result: UiMcpServer[] = [];
		for (const [name, entry] of Object.entries(map)) {
			if (!isRecord(entry)) continue;
			const url =
				typeof entry.serverUrl === "string" && entry.serverUrl.trim()
					? entry.serverUrl.trim()
					: typeof entry.url === "string" && entry.url.trim()
						? entry.url.trim()
						: undefined;
			const command = typeof entry.command === "string" && entry.command.trim() ? entry.command.trim() : undefined;
			result.push({
				name,
				scope: "global",
				engine: "agy",
				command,
				args: Array.isArray(entry.args) ? entry.args.map(String) : undefined,
				cwd: typeof entry.cwd === "string" && entry.cwd.trim() ? entry.cwd.trim() : undefined,
				env: toStringRecord(entry.env),
				url,
				headers: toStringRecord(entry.headers),
				type: url ? "http" : "stdio",
				timeout: typeof entry.timeout === "number" ? entry.timeout : undefined,
				enabled: entry.disabled !== true,
				description: typeof entry.description === "string" ? entry.description : undefined,
				status: "stopped",
			});
		}
		return result;
	} catch {
		return [];
	}
}

/** 保存（新增或编辑/重命名）agy MCP 服务器到 ~/.gemini/config/mcp_config.json */
export async function saveAgyMcpServer(
	server: UiMcpServer,
	prevName?: string,
	filePath = getAgyMcpConfigPath(),
): Promise<McpMutationResult> {
	const name = server.name.trim();
	if (!isValidMcpServerName(name)) {
		return { ok: false, error: "服务器名称仅允许包含英文字母、数字、下划线及中划线" };
	}
	try {
		const raw = readAgyRawConfig(filePath);
		const servers: Record<string, Record<string, unknown>> = {
			...(isRecord(raw.mcpServers) ? (raw.mcpServers as Record<string, Record<string, unknown>>) : {}),
		};
		const oldName = prevName?.trim();
		const renaming = Boolean(oldName && oldName !== name);
		if (renaming && oldName) {
			if (!Object.hasOwn(servers, oldName)) return { ok: false, error: `源服务器 ${oldName} 不存在` };
			if (Object.hasOwn(servers, name)) return { ok: false, error: `目标服务器 ${name} 已存在` };
		}

		// 保留原条目中的未知扩展字段，仅覆写 UI 可编辑字段
		const prevEntry = renaming && oldName ? servers[oldName] : servers[name];
		const entry: Record<string, unknown> = isRecord(prevEntry) ? { ...prevEntry } : {};
		const isHttp = Boolean(server.url?.trim()) || server.type === "http" || server.type === "streamable-http";

		if (isHttp) {
			const url = server.url?.trim();
			if (!url) return { ok: false, error: "HTTP 类型 MCP 服务器必须填写 URL" };
			entry.serverUrl = url;
			delete entry.url;
			delete entry.command;
			delete entry.args;
			delete entry.cwd;
			delete entry.env;
			if (server.headers && Object.keys(server.headers).length > 0) {
				entry.headers = server.headers;
			} else {
				delete entry.headers;
			}
		} else {
			const cmd = server.command?.trim();
			if (!cmd) return { ok: false, error: "stdio 类型 MCP 服务器必须填写启动命令" };
			entry.command = cmd;
			if (Array.isArray(server.args) && server.args.length > 0) entry.args = server.args.map(String);
			else delete entry.args;
			if (server.cwd?.trim()) entry.cwd = server.cwd.trim();
			else delete entry.cwd;
			if (server.env && Object.keys(server.env).length > 0) entry.env = server.env;
			else delete entry.env;
			delete entry.serverUrl;
			delete entry.url;
			delete entry.headers;
		}

		if (typeof server.timeout === "number" && server.timeout > 0) entry.timeout = server.timeout;
		else delete entry.timeout;

		if (server.description?.trim()) entry.description = server.description.trim();
		else delete entry.description;

		entry.disabled = server.enabled === false;

		if (renaming && oldName) {
			delete servers[oldName];
		}
		servers[name] = entry;
		await writeAgyRawConfig(filePath, { ...raw, mcpServers: servers });
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** 删除 agy MCP 服务器 */
export async function deleteAgyMcpServer(name: string, filePath = getAgyMcpConfigPath()): Promise<McpMutationResult> {
	const clean = name.trim();
	try {
		const raw = readAgyRawConfig(filePath);
		const servers: Record<string, unknown> = {
			...(isRecord(raw.mcpServers) ? raw.mcpServers : {}),
		};
		if (!Object.hasOwn(servers, clean)) {
			return { ok: false, error: `agy MCP 服务器 ${clean} 不存在` };
		}
		delete servers[clean];
		await writeAgyRawConfig(filePath, { ...raw, mcpServers: servers });
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** 启停 agy MCP 服务器（映射为 disabled 字段） */
export async function toggleAgyMcpServer(
	name: string,
	enabled: boolean,
	filePath = getAgyMcpConfigPath(),
): Promise<McpMutationResult> {
	const clean = name.trim();
	try {
		const raw = readAgyRawConfig(filePath);
		const servers: Record<string, Record<string, unknown>> = {
			...(isRecord(raw.mcpServers) ? (raw.mcpServers as Record<string, Record<string, unknown>>) : {}),
		};
		if (!Object.hasOwn(servers, clean) || !isRecord(servers[clean])) {
			return { ok: false, error: `agy MCP 服务器 ${clean} 不存在` };
		}
		servers[clean] = { ...servers[clean], disabled: !enabled };
		await writeAgyRawConfig(filePath, { ...raw, mcpServers: servers });
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** 聚合所有已支持引擎（pi + agy）的 MCP 服务器清单 */
export function listAllEnginesMcpServers(opts: {
	agentDir?: string;
	cwd?: string;
	dataDir?: string;
	bridge?: McpBridge;
	agyConfigPath?: string;
}): MultiEngineMcpListResult {
	const pi = listAllMcpServers({
		agentDir: opts.agentDir,
		cwd: opts.cwd,
		dataDir: opts.dataDir,
		bridge: opts.bridge,
	});
	const agyConfigPath = opts.agyConfigPath ?? getAgyMcpConfigPath();
	const piServers: UiMcpServer[] = pi.servers.map((s) => ({ ...s, engine: "pi" }));
	const agyServers = readAgyMcpServers(agyConfigPath);
	return {
		servers: [...piServers, ...agyServers],
		globalPath: pi.globalPath,
		projectPath: pi.projectPath,
		agyConfigPath,
	};
}

/** 按目标引擎保存 MCP 服务器 */
export async function saveEngineMcpServer(opts: {
	engine?: McpEngineId;
	agentDir?: string;
	cwd?: string;
	dataDir?: string;
	server: UiMcpServer;
	prevName?: string;
	prevScope?: McpScope;
	agyConfigPath?: string;
}): Promise<McpMutationResult> {
	const engine = opts.engine ?? opts.server.engine ?? "pi";
	if (engine === "agy") {
		return saveAgyMcpServer(opts.server, opts.prevName, opts.agyConfigPath);
	}
	return savePiMcpServer({
		agentDir: opts.agentDir,
		cwd: opts.cwd,
		dataDir: opts.dataDir,
		server: opts.server,
		prevName: opts.prevName,
		prevScope: opts.prevScope,
	});
}

/** 按目标引擎删除 MCP 服务器 */
export async function deleteEngineMcpServer(opts: {
	engine?: McpEngineId;
	agentDir?: string;
	cwd?: string;
	dataDir?: string;
	name: string;
	scope: McpScope;
	agyConfigPath?: string;
}): Promise<McpMutationResult> {
	if (opts.engine === "agy") {
		return deleteAgyMcpServer(opts.name, opts.agyConfigPath);
	}
	return deletePiMcpServer({
		agentDir: opts.agentDir,
		cwd: opts.cwd,
		dataDir: opts.dataDir,
		name: opts.name,
		scope: opts.scope,
	});
}

/** 按目标引擎启停 MCP 服务器 */
export async function toggleEngineMcpServer(opts: {
	engine?: McpEngineId;
	agentDir?: string;
	cwd?: string;
	dataDir?: string;
	name: string;
	scope: McpScope;
	enabled: boolean;
	agyConfigPath?: string;
}): Promise<McpMutationResult> {
	if (opts.engine === "agy") {
		return toggleAgyMcpServer(opts.name, opts.enabled, opts.agyConfigPath);
	}
	return togglePiMcpServer({
		agentDir: opts.agentDir,
		cwd: opts.cwd,
		dataDir: opts.dataDir,
		name: opts.name,
		scope: opts.scope,
		enabled: opts.enabled,
	});
}

/**
 * 供 UniversalSession 等非 pi 会话复用的精简 MCP 操作派发器：
 * 执行写操作后统一广播 `mcp_servers` 与 `pushSettings()`，并给出必要提示。
 */
export async function executeSessionMcpMutation(opts: {
	action:
		| { type: "save"; server: UiMcpServer; prevName?: string; prevScope?: McpScope }
		| { type: "delete"; name: string; scope: McpScope; engine?: McpEngineId }
		| { type: "toggle"; name: string; scope: McpScope; enabled: boolean; engine?: McpEngineId }
		| { type: "reload"; engine?: McpEngineId };
	agentDir?: string;
	cwd?: string;
	dataDir?: string;
	send: (msg: ServerMessage) => void;
	pushSettings: () => void;
}): Promise<void> {
	const { action, agentDir, cwd, dataDir, send, pushSettings } = opts;
	const broadcast = () => {
		const mcp = listAllEnginesMcpServers({ agentDir, cwd, dataDir });
		send({
			type: "mcp_servers",
			servers: mcp.servers,
			globalConfigPath: mcp.globalPath,
			projectConfigPath: mcp.projectPath,
			agyConfigPath: mcp.agyConfigPath,
		});
		pushSettings();
	};
	if (action.type === "reload") {
		broadcast();
		send({
			type: "notice",
			level: "info",
			text: action.engine === "agy" ? "已刷新 agy MCP 配置" : "已刷新 MCP 配置",
			textEn: action.engine === "agy" ? "Refreshed agy MCP config" : "Refreshed MCP config",
		});
		return;
	}
	const targetEngine: McpEngineId = action.type === "save" ? (action.server.engine ?? "pi") : (action.engine ?? "pi");
	const res =
		action.type === "save"
			? await saveEngineMcpServer({
					engine: targetEngine,
					agentDir,
					cwd,
					dataDir,
					server: action.server,
					prevName: action.prevName,
					prevScope: action.prevScope,
				})
			: action.type === "delete"
				? await deleteEngineMcpServer({
						engine: targetEngine,
						agentDir,
						cwd,
						dataDir,
						name: action.name,
						scope: action.scope,
					})
				: await toggleEngineMcpServer({
						engine: targetEngine,
						agentDir,
						cwd,
						dataDir,
						name: action.name,
						scope: action.scope,
						enabled: action.enabled,
					});
	if (!res.ok) {
		send({
			type: "notice",
			level: "error",
			text: res.error || "MCP 操作失败",
			textEn: res.error || "MCP operation failed",
		});
		return;
	}
	broadcast();
	if (action.type === "save" && targetEngine === "agy") {
		send({
			type: "notice",
			level: "info",
			text: "已保存 agy MCP 配置（新开会话后生效）",
			textEn: "Saved agy MCP config (takes effect in new sessions)",
		});
	}
}
