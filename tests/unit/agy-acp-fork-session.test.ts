import { describe, expect, it, vi } from "vitest";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";

describe("agy-acp 原生 session/fork", () => {
	it("调用 session/fork 返回新 sessionId 并登记到 loadedSessions 与 activeSessionId", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-fork-test");
		const fakeProc = { pid: 12345 } as unknown as ReturnType<AgyAcpDriver["ensureAcpReady"]>;
		const ensureAcpReady = vi
			.spyOn(driver as unknown as { ensureAcpReady: () => Promise<unknown> }, "ensureAcpReady")
			.mockResolvedValue(fakeProc);
		const getMcpServers = vi
			.spyOn(driver as unknown as { getMcpServers: () => unknown[] }, "getMcpServers")
			.mockReturnValue([{ name: "demo", command: "node", args: [] }]);
		const sendRpc = vi
			.spyOn(driver as unknown as { sendRpc: (proc: unknown, method: string, params: unknown) => Promise<unknown> }, "sendRpc")
			.mockResolvedValue({ sessionId: "  forked-sid-001  " });

		const newSid = await driver.forkSession("orig-sid-001");

		expect(newSid).toBe("forked-sid-001");
		expect(ensureAcpReady).toHaveBeenCalledTimes(1);
		expect(getMcpServers).toHaveBeenCalledTimes(1);
		expect(sendRpc).toHaveBeenCalledWith(fakeProc, "session/fork", {
			sessionId: "orig-sid-001",
			cwd: "/tmp/agy-fork-test",
			mcpServers: [{ name: "demo", command: "node", args: [] }],
		});
		const internal = driver as unknown as {
			activeSessionId: string | null;
			loadedSessions: Map<string, { cwd: string; modelId: string; effort: string }>;
		};
		expect(internal.activeSessionId).toBe("forked-sid-001");
		expect(internal.loadedSessions.get("forked-sid-001")).toEqual({
			cwd: "/tmp/agy-fork-test",
			modelId: "",
			effort: "",
		});
	});

	it("空 sessionId 直接返回空字符串且不启动 ACP 进程", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-fork-test");
		const ensureAcpReady = vi.spyOn(
			driver as unknown as { ensureAcpReady: () => Promise<unknown> },
			"ensureAcpReady",
		);
		expect(await driver.forkSession("   ")).toBe("");
		expect(ensureAcpReady).not.toHaveBeenCalled();
	});

	it("RPC 异常时记录警告并返回空字符串以便上层降级", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-fork-test");
		vi.spyOn(driver as unknown as { ensureAcpReady: () => Promise<unknown> }, "ensureAcpReady").mockResolvedValue({});
		vi.spyOn(driver as unknown as { getMcpServers: () => unknown[] }, "getMcpServers").mockReturnValue([]);
		vi.spyOn(driver as unknown as { sendRpc: () => Promise<unknown> }, "sendRpc").mockRejectedValue(
			new Error("session not found"),
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		expect(await driver.forkSession("missing-sid")).toBe("");
		expect(warn).toHaveBeenCalledWith("[agy-acp] forkSession failed:", "session not found");
		warn.mockRestore();
	});
});
