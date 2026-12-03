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

	it("AgyAcpDriver injects enabled MCP servers for normal mode and skips quick-ask mode", () => {
		const { cwd, agentDir } = createMcpFixture();
		const normal = new AgyAcpDriver(cwd, { agentDir });
		const normalServers = (normal as unknown as { getMcpServers: () => Array<{ name: string }> }).getMcpServers();
		expect(normalServers.map((s) => s.name)).toEqual(["demo_http", "demo_stdio"]);

		const quick = new AgyAcpDriver(cwd, { agentDir, extraArgs: ["--agent", "quick-ask"], quickAskDir: cwd });
		const quickServers = (quick as unknown as { getMcpServers: () => Array<{ name: string }> }).getMcpServers();
		expect(quickServers).toEqual([]);
	});

	it("CodebuddyAcpDriver injects enabled MCP servers from agentDir/project mcp.json", () => {
		const { cwd, agentDir } = createMcpFixture();
		const driver = new CodebuddyAcpDriver(cwd, { agentDir });
		const servers = (driver as unknown as { getMcpServers: () => Array<{ name: string }> }).getMcpServers();
		expect(servers.map((s) => s.name)).toEqual(["demo_http", "demo_stdio"]);
	});

	it("isBotToolHighPrivilege aligns all high-risk browser/phone/eval tools", () => {
		for (const tool of ["browser_page", "browser_script", "browser_design", "phone", "eval", "load_tools"]) {
			expect(isBotToolHighPrivilege(tool)).toBe(true);
		}
	});
});
