/**
 * Antigravity（agy）极简模式（quick-ask）提示词与配置单源：
 * - 极简 Agent 模板（agent.md）：剔除默认编码提示词与工具；
 * - 极简补注上下文：OS/当前工作目录、项目级 AGENTS.md 与已启用的 <mcp_servers> 清单；
 * - agy-quick（ACP）与 agy-q（原生）统一从此处取用，改提示词只需改这一个文件。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const AGY_QUICK_ASK_AGENT_NAME = "quick-ask";

/** 极简 Agent 模板（excludeDefaultComponents 会剔除默认 <user_information>、AGENTS.md 与 <mcp_servers>） */
export const AGY_QUICK_ASK_AGENT_MD = [
	"---",
	`name: ${AGY_QUICK_ASK_AGENT_NAME}`,
	"description: 随手问极简 Agent（不含默认编码提示词与工具）",
	"mainAgent: true",
	"subagent: false",
	"tools: []",
	"inheritMcp: false",
	"inheritCustomizations: false",
	"excludeDefaultComponents: true",
	"---",
	"",
].join("\n");

/**
 * 获取并确保随手问专用目录及极简 Agent 配置存在，避免带入默认编码提示词与工具
 */
export function ensureAgyQuickAskDir(): string {
	const dir = join(tmpdir(), "pi-quick-ask");
	const agentDir = join(dir, ".agents", "agents", AGY_QUICK_ASK_AGENT_NAME);
	const agentFile = join(agentDir, "agent.md");
	try {
		mkdirSync(agentDir, { recursive: true });
		if (!existsSync(agentFile) || readFileSync(agentFile, "utf8") !== AGY_QUICK_ASK_AGENT_MD) {
			writeFileSync(agentFile, AGY_QUICK_ASK_AGENT_MD, "utf8");
		}
	} catch {}
	return dir;
}

/**
 * 构造极简模式（quick-ask）需要补注的上下文片段：
 * OS 与当前工作目录、项目级 AGENTS.md（<RULE>）、已启用的 <mcp_servers> 清单。
 * agy-quick（ACP）与 agy-q（原生）共用此单源，保证两边极简提示词一致。
 */
export function buildAgyQuickAskPromptParts(cwd?: string): string[] {
	const quickParts: string[] = [];
	const envLines = [`OS: ${process.platform}`];
	if (cwd) envLines.push(`Current working directory: ${cwd}`);
	quickParts.push(envLines.join("\n"));
	if (cwd) {
		const agentsPath = join(cwd, "AGENTS.md");
		try {
			if (existsSync(agentsPath)) {
				const agentsContent = readFileSync(agentsPath, "utf8").trim();
				if (agentsContent) {
					quickParts.push(`<RULE[${agentsPath}]>\n${agentsContent}\n</RULE[${agentsPath}]>`);
				}
			}
		} catch {
			// 读取项目 AGENTS.md 失败时不阻塞会话启动
		}
	}
	const mcpBlock = buildQuickAskMcpServersBlock();
	if (mcpBlock) quickParts.push(mcpBlock);
	return quickParts;
}

/**
 * 为 agy-quick 极简模式动态构造 `<mcp_servers>` 清单：
 * 读取本机 Antigravity 的 mcp_config.json 中未禁用的服务器，并扫描 `<appDataDir>/mcp/<serverName>/*.json` 列出工具名，
 * 让模型在缺少默认 `<mcp_servers>` 组件时仍可正确通过 `call_mcp_tool` 调用延迟加载的 MCP 工具。
 */
function buildQuickAskMcpServersBlock(): string | undefined {
	const home = homedir();
	const configCandidates = [
		join(home, ".gemini", "config", "mcp_config.json"),
		join(home, ".gemini", "antigravity", "mcp_config.json"),
		join(home, ".gemini", "antigravity-cli", "mcp_config.json"),
	];
	const enabledServers = new Set<string>();
	for (const cfgPath of configCandidates) {
		try {
			if (!existsSync(cfgPath)) continue;
			const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as {
				mcpServers?: Record<string, { disabled?: boolean }>;
			};
			const servers = parsed?.mcpServers;
			if (!servers || typeof servers !== "object") continue;
			for (const [name, entry] of Object.entries(servers)) {
				if (entry && entry.disabled === true) continue;
				enabledServers.add(name);
			}
		} catch {
			// 配置解析失败时跳过，不影响会话启动
		}
	}
	if (enabledServers.size === 0) return undefined;

	const appDataDir = join(home, ".gemini", "antigravity-cli");
	const mcpRoot = join(appDataDir, "mcp");
	const lines: string[] = [
		"<mcp_servers>",
		`Each MCP server has a directory \`${mcpRoot}/<serverName>\` containing tool schemas (\`<toolName>.json\`) and optionally an \`instructions.md\` file with best practices.`,
		"Use `call_mcp_tool` to invoke lazy-loaded MCP tools after reading their schema when needed:",
	];
	let hasAny = false;
	for (const serverName of Array.from(enabledServers).sort()) {
		const serverDir = join(mcpRoot, serverName);
		let toolNames: string[] = [];
		try {
			if (existsSync(serverDir)) {
				toolNames = readdirSync(serverDir)
					.filter((f) => f.endsWith(".json"))
					.map((f) => f.slice(0, -5))
					.sort();
			}
		} catch {
			// 目录读取失败时退化为仅列出服务器名
		}
		lines.push(`# ${serverName}`);
		if (toolNames.length > 0) {
			lines.push("Tools:");
			lines.push(...toolNames);
		}
		hasAny = true;
	}
	if (!hasAny) return undefined;
	lines.push("</mcp_servers>");
	return lines.join("\n");
}
