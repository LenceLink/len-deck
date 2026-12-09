import type { McpServerSpec } from "../mcp-bridge.js";

/**
 * 外部 CLI 引擎（agy / Claude Code / Codex / CodeBuddy）各自加载自身原生 MCP 配置。
 * 已关闭将 pi-web-ui（`<agentDir>/mcp.json` + `<cwd>/.pi/mcp.json`）的 MCP 服务器转发到外部引擎，
 * 避免与外部引擎原生配置重复或冲突；宿主内部端点（`pi_host`）仍由 `withInternalMcpServer` 独立注入。
 */

export function collectEnabledMcpServers(_opts: {
	cwd: string;
	agentDir?: string;
	dataDir?: string;
}): Record<string, McpServerSpec> {
	return {};
}

export const INTERNAL_MCP_SERVER_NAME = "pi_host";

/** 将宿主会话级内部 MCP 端点合入已启用的服务列表，不修改磁盘配置文件。 */
export function withInternalMcpServer(
	servers: Record<string, McpServerSpec>,
	internal?: { url: string; token: string } | null,
): Record<string, McpServerSpec> {
	if (!internal?.url || !internal?.token) return servers;
	return {
		...servers,
		[INTERNAL_MCP_SERVER_NAME]: {
			type: "http",
			url: internal.url,
			headers: { Authorization: `Bearer ${internal.token}` },
		},
	};
}

function isRemoteSpec(spec: McpServerSpec): boolean {
	return Boolean(spec.url) && spec.type !== "stdio";
}

/** Claude Code `--mcp-config` file body. Only fields Claude's schema knows are emitted. */
export function toClaudeMcpConfig(servers: Record<string, McpServerSpec>): {
	mcpServers: Record<string, Record<string, unknown>>;
} {
	const mcpServers: Record<string, Record<string, unknown>> = {};
	for (const [name, spec] of Object.entries(servers)) {
		if (isRemoteSpec(spec)) {
			mcpServers[name] = {
				type: "http",
				url: spec.url,
				...(spec.headers && Object.keys(spec.headers).length ? { headers: spec.headers } : {}),
			};
		} else if (spec.command) {
			mcpServers[name] = {
				type: "stdio",
				command: spec.command,
				args: spec.args ?? [],
				...(spec.env && Object.keys(spec.env).length ? { env: spec.env } : {}),
			};
		}
	}
	return { mcpServers };
}

/** TOML literal for a `codex -c key=value` override (JSON strings/arrays are valid TOML). */
function tomlValue(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value === "boolean") return String(value);
	if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
	if (value && typeof value === "object")
		return `{ ${Object.entries(value)
			.map(([k, v]) => `${JSON.stringify(k)} = ${tomlValue(v)}`)
			.join(", ")} }`;
	throw new Error(`Unsupported MCP config value: ${String(value)}`);
}

/**
 * `-c mcp_servers.<name>.<key>=<toml>` overrides for `codex exec`. HTTP header values (usually
 * bearer tokens) travel through `env_http_headers` + the returned env so they stay out of argv.
 */
export function toCodexMcpOverrides(servers: Record<string, McpServerSpec>): {
	args: string[];
	env: Record<string, string>;
} {
	const args: string[] = [];
	const env: Record<string, string> = {};
	const push = (name: string, key: string, value: unknown) => {
		args.push("-c", `mcp_servers.${name}.${key}=${tomlValue(value)}`);
	};
	for (const [name, spec] of Object.entries(servers)) {
		if (isRemoteSpec(spec)) {
			push(name, "url", spec.url);
			const headers = Object.entries(spec.headers ?? {});
			if (headers.length) {
				const envHeaders: Record<string, string> = {};
				headers.forEach(([header, value], i) => {
					const envName = `PI_MCP_${name.replace(/-/g, "_").toUpperCase()}_H${i}`;
					env[envName] = value;
					envHeaders[header] = envName;
				});
				push(name, "env_http_headers", envHeaders);
			}
		} else if (spec.command) {
			push(name, "command", spec.command);
			if (spec.args?.length) push(name, "args", spec.args);
			if (spec.env && Object.keys(spec.env).length) push(name, "env", spec.env);
			if (spec.cwd) push(name, "cwd", spec.cwd);
		} else continue;
		if (typeof spec.timeout === "number" && spec.timeout > 0) push(name, "tool_timeout_sec", spec.timeout);
		// The driver runs `--ask-for-approval never`; Codex rejects MCP calls that would need a
		// prompt ("requires approval, but approval policy is never"), so servers the user enabled
		// in pi are pre-approved — same trust level as Claude's --dangerously-skip-permissions.
		push(name, "default_tools_approval_mode", "approve");
	}
	return { args, env };
}

/** 构造 ACP `session/new` / `session/load` 所需的 `mcpServers` 列表（ACP 协议要求 headers/env 为数组形式）。 */
export function toAcpMcpServers(
	servers: Record<string, McpServerSpec>,
): Array<
	| { name: string; type: "http"; url: string; headers: Array<{ name: string; value: string }> }
	| { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
> {
	const list: Array<
		| { name: string; type: "http"; url: string; headers: Array<{ name: string; value: string }> }
		| { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
	> = [];
	for (const [name, spec] of Object.entries(servers)) {
		if (isRemoteSpec(spec) && spec.url) {
			list.push({
				name,
				type: "http",
				url: spec.url,
				headers: Object.entries(spec.headers ?? {}).map(([k, v]) => ({ name: k, value: v })),
			});
		} else if (spec.command) {
			list.push({
				name,
				command: spec.command,
				args: spec.args ?? [],
				env: Object.entries(spec.env ?? {}).map(([k, v]) => ({ name: k, value: v })),
			});
		}
	}
	return list;
}
