import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
	launch: { file: "/root/.local/bin/codebuddy", args: [] as string[] },
	throwError: false,
}));

vi.mock("../../server/engine-cli.js", () => ({
	probeEngineCliVersion: vi.fn(async () => ({ available: false })),
	resolveEngineCliLaunch: vi.fn(() => {
		if (mockState.throwError) throw new Error("CLI executable not found");
		return mockState.launch;
	}),
}));

import { resolveResidualCliPath } from "../../server/engine-probe.js";

describe("resolveResidualCliPath 残留 CLI 路径解析", () => {
	beforeEach(() => {
		mockState.launch = { file: "/root/.local/bin/codebuddy", args: [] };
		mockState.throwError = false;
	});

	it("原生包装脚本返回可执行文件本身路径", () => {
		expect(resolveResidualCliPath("codebuddy-acp")).toBe("/root/.local/bin/codebuddy");
	});

	it("Node 包装命令返回真实入口脚本路径", () => {
		mockState.launch = {
			file: process.execPath,
			args: ["/usr/local/lib/node_modules/@qoder-ai/qodercli/bin/qodercli.js", "--version"],
		};
		expect(resolveResidualCliPath("qoder-acp")).toBe("/usr/local/lib/node_modules/@qoder-ai/qodercli/bin/qodercli.js");
	});

	it("解析失败或无 cliCommand 时返回 undefined", () => {
		mockState.throwError = true;
		expect(resolveResidualCliPath("codebuddy-acp")).toBeUndefined();
		mockState.throwError = false;
		expect(resolveResidualCliPath("durable")).toBeUndefined();
		expect(resolveResidualCliPath("unknown-engine")).toBeUndefined();
	});
});
