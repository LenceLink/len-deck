import { beforeEach, describe, expect, it, vi } from "vitest";

const { findMock, runProcessMock, resolveCliMock } = vi.hoisted(() => ({
	findMock: vi.fn(),
	runProcessMock: vi.fn(),
	resolveCliMock: vi.fn(),
}));

vi.mock("../../server/native-cli-discovery.js", () => ({
	findNativeCliExecutable: findMock,
}));

vi.mock("../../server/run-process.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../server/run-process.js")>()),
	runProcess: runProcessMock,
}));

vi.mock("../../server/engine-cli.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../server/engine-cli.js")>()),
	resolveCliExecutableLaunch: resolveCliMock,
}));

import { ensureAcpAdapterLaunch } from "../../server/universal/acp/launch.js";
import { ENGINE_PACKAGES } from "../../server/engine-probe.js";

beforeEach(() => {
	findMock.mockReset();
	runProcessMock.mockReset();
	resolveCliMock.mockReset().mockImplementation((file: string, args: readonly string[] = []) => ({
		file,
		args: [...args],
	}));
});

describe("ACP adapter auto-install and engine catalog coupling", () => {
	it("does not auto-install by default when the adapter is missing", async () => {
		findMock.mockReturnValue(undefined);
		await expect(
			ensureAcpAdapterLaunch({
				label: "Claude ACP",
				candidates: ["claude-agent-acp"],
				installPackage: "@agentclientprotocol/claude-agent-acp",
				installHint: "npm i -g @agentclientprotocol/claude-agent-acp",
			}),
		).rejects.toThrow("Claude ACP adapter executable not found");
		expect(runProcessMock).not.toHaveBeenCalled();
	});

	it("auto-installs a missing ACP adapter once under concurrent calls only when explicitly enabled", async () => {
		let installed = false;
		findMock.mockImplementation(() => (installed ? "/usr/local/bin/claude-agent-acp" : undefined));
		runProcessMock.mockImplementation(async () => {
			await new Promise((r) => setTimeout(r, 20));
			installed = true;
			return { code: 0, stdout: "added 1 package", stderr: "", timedOut: false };
		});

		const opts = {
			label: "Claude ACP",
			candidates: ["claude-agent-acp"],
			installPackage: "@agentclientprotocol/claude-agent-acp",
			installHint: "npm i -g @agentclientprotocol/claude-agent-acp",
			autoInstall: true,
		};
		const [first, second] = await Promise.all([ensureAcpAdapterLaunch(opts), ensureAcpAdapterLaunch(opts)]);
		expect(first).toEqual({ file: "/usr/local/bin/claude-agent-acp", args: [] });
		expect(second).toEqual({ file: "/usr/local/bin/claude-agent-acp", args: [] });
		expect(runProcessMock).toHaveBeenCalledTimes(1);
		expect(runProcessMock.mock.calls[0]?.[0]).toMatchObject({
			cmd: "npm",
			args: ["i", "-g", "@agentclientprotocol/claude-agent-acp"],
		});
	});

	it("does not auto-install when autoInstall is false", async () => {
		findMock.mockReturnValue(undefined);
		await expect(
			ensureAcpAdapterLaunch({
				label: "Codex ACP",
				candidates: ["codex-acp"],
				installPackage: "@agentclientprotocol/codex-acp",
				autoInstall: false,
			}),
		).rejects.toThrow("Codex ACP adapter executable not found");
		expect(runProcessMock).not.toHaveBeenCalled();
	});

	it("associates claude engine with its official ACP adapter package", () => {
		expect(ENGINE_PACKAGES.claude.acpPackageName).toBe("@agentclientprotocol/claude-agent-acp");
		expect(ENGINE_PACKAGES.codex.acpPackageName).toBe("@agentclientprotocol/codex-acp");
		expect(ENGINE_PACKAGES.pi.acpPackageName).toBeNull();
	});
});
