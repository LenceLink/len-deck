import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	deleteAgyMcpServer,
	listAllEnginesMcpServers,
	readAgyMcpServers,
	saveAgyMcpServer,
	toggleAgyMcpServer,
} from "../../server/domains/engine-mcp-config.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-engine-mcp-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("engine-mcp-config (pi + agy)", () => {
	it("读取 agy mcp_config.json 并映射 serverUrl 与 disabled 字段", () => {
		const dir = makeTempDir();
		const cfgPath = join(dir, "mcp_config.json");
		writeFileSync(
			cfgPath,
			JSON.stringify({
				mcpServers: {
					"ast-grep": {
						serverUrl: "http://127.0.0.1:3132/mcp",
						disabled: false,
						customFlag: "keep-me",
					},
					"local-stdio": {
						command: "npx",
						args: ["-y", "demo-mcp"],
						disabled: true,
					},
				},
			}),
		);

		const list = readAgyMcpServers(cfgPath);
		expect(list).toHaveLength(2);
		expect(list[0]).toMatchObject({
			name: "ast-grep",
			engine: "agy",
			scope: "global",
			url: "http://127.0.0.1:3132/mcp",
			type: "http",
			enabled: true,
		});
		expect(list[1]).toMatchObject({
			name: "local-stdio",
			engine: "agy",
			scope: "global",
			command: "npx",
			args: ["-y", "demo-mcp"],
			type: "stdio",
			enabled: false,
		});
	});

	it("saveAgyMcpServer 支持新增、编辑保留未知字段、重命名与 stdio/http 切换", async () => {
		const dir = makeTempDir();
		const cfgPath = join(dir, "mcp_config.json");
		writeFileSync(
			cfgPath,
			JSON.stringify({
				otherTopLevel: 42,
				mcpServers: {
					"ast-grep": {
						serverUrl: "http://127.0.0.1:3132/mcp",
						disabled: false,
						vendorMeta: { keep: true },
					},
				},
			}),
		);

		// 重命名并更新 headers
		const renameRes = await saveAgyMcpServer(
			{
				name: "ast-grep-v2",
				scope: "global",
				engine: "agy",
				type: "http",
				url: "http://127.0.0.1:4000/mcp",
				headers: { Authorization: "Bearer test" },
				enabled: true,
			},
			"ast-grep",
			cfgPath,
		);
		expect(renameRes).toEqual({ ok: true });

		const rawAfterRename = JSON.parse(readFileSync(cfgPath, "utf8"));
		expect(rawAfterRename.otherTopLevel).toBe(42);
		expect(rawAfterRename.mcpServers["ast-grep"]).toBeUndefined();
		expect(rawAfterRename.mcpServers["ast-grep-v2"]).toEqual({
			serverUrl: "http://127.0.0.1:4000/mcp",
			headers: { Authorization: "Bearer test" },
			disabled: false,
			vendorMeta: { keep: true },
		});

		// 切换为 stdio
		const stdioRes = await saveAgyMcpServer(
			{
				name: "ast-grep-v2",
				scope: "global",
				engine: "agy",
				type: "stdio",
				command: "node",
				args: ["server.js"],
				enabled: false,
			},
			"ast-grep-v2",
			cfgPath,
		);
		expect(stdioRes).toEqual({ ok: true });
		const rawAfterStdio = JSON.parse(readFileSync(cfgPath, "utf8"));
		expect(rawAfterStdio.mcpServers["ast-grep-v2"]).toEqual({
			command: "node",
			args: ["server.js"],
			disabled: true,
			vendorMeta: { keep: true },
		});
	});

	it("toggleAgyMcpServer 与 deleteAgyMcpServer 正常更新并持久化", async () => {
		const dir = makeTempDir();
		const cfgPath = join(dir, "mcp_config.json");
		writeFileSync(
			cfgPath,
			JSON.stringify({
				mcpServers: {
					demo: { serverUrl: "http://127.0.0.1:3132/mcp", disabled: false },
				},
			}),
		);

		const toggleOff = await toggleAgyMcpServer("demo", false, cfgPath);
		expect(toggleOff).toEqual({ ok: true });
		expect(readAgyMcpServers(cfgPath)[0]?.enabled).toBe(false);

		const del = await deleteAgyMcpServer("demo", cfgPath);
		expect(del).toEqual({ ok: true });
		expect(readAgyMcpServers(cfgPath)).toEqual([]);
	});

	it("listAllEnginesMcpServers 聚合 pi 与 agy 清单且各自标注 engine", () => {
		const dir = makeTempDir();
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "proj");
		const agyCfg = join(dir, "mcp_config.json");
		writeFileSync(
			join(dir, "mcp_config.json"),
			JSON.stringify({ mcpServers: { a1: { serverUrl: "http://localhost:1" } } }),
		);

		const res = listAllEnginesMcpServers({ agentDir, cwd, dataDir: dir, agyConfigPath: agyCfg });
		expect(res.agyConfigPath).toBe(agyCfg);
		expect(res.servers.find((s) => s.name === "a1")?.engine).toBe("agy");
	});
});
