import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isBotToolHighPrivilege } from "../../server/device-center/bot-execution.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import { CodebuddyAcpDriver } from "../../server/universal/drivers/codebuddy-acp.js";

describe("multi-engine tool alignment", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop()!;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function createMcpFixture(): { cwd: string; agentDir: string } {
		const root = mkdtempSync(join(tmpdir(), "pi-tool-align-"));
		tempDirs.push(root);
		const cwd = join(root, "ws");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					demo_http: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer t" } },
					demo_stdio: { command: "node", args: ["server.js"] },
					disabled_srv: { command: "node", args: ["off.js"], enabled: false },
				},
			}),
		);
		return { cwd, agentDir };
	}

	// 14f910b8：pi 侧 MCP 配置不再转发给外部 CLI 引擎（各引擎加载自身原生配置），两种模式都应返回空。
	it("AgyAcpDriver 不再转发 pi 侧 MCP 配置（normal 与 quick-ask 都为空）", () => {
		const { cwd, agentDir } = createMcpFixture();
		const normal = new AgyAcpDriver(cwd, { agentDir });
		const normalServers = (normal as unknown as { getMcpServers: () => Array<{ name: string }> }).getMcpServers();
		expect(normalServers).toEqual([]);

		const quick = new AgyAcpDriver(cwd, { agentDir, extraArgs: ["--agent", "quick-ask"], quickAskDir: cwd });
		const quickServers = (quick as unknown as { getMcpServers: () => Array<{ name: string }> }).getMcpServers();
		expect(quickServers).toEqual([]);
	});

	// 同上：外部引擎不再接收 pi 侧 MCP 配置。
	it("CodebuddyAcpDriver 不再转发 pi 侧 MCP 配置", () => {
		const { cwd, agentDir } = createMcpFixture();
		const driver = new CodebuddyAcpDriver(cwd, { agentDir });
		const servers = (driver as unknown as { getMcpServers: () => Array<{ name: string }> }).getMcpServers();
		expect(servers).toEqual([]);
	});

	it("isBotToolHighPrivilege aligns all high-risk browser/phone/eval tools", () => {
		for (const tool of ["browser_page", "browser_script", "browser_design", "phone", "eval", "load_tools"]) {
			expect(isBotToolHighPrivilege(tool)).toBe(true);
		}
	});
});
