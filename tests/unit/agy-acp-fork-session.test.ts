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
			.spyOn(
				driver as unknown as { sendRpc: (proc: unknown, method: string, params: unknown) => Promise<unknown> },
				"sendRpc",
			)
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

	it("未加载过的会话先 session/resume 预恢复，再 session/fork", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-fork-test");
		const fakeProc = { pid: 12345 } as unknown as ReturnType<AgyAcpDriver["ensureAcpReady"]>;
		vi.spyOn(driver as unknown as { ensureAcpReady: () => Promise<unknown> }, "ensureAcpReady").mockResolvedValue(
			fakeProc,
		);
		const getMcpServers = vi
			.spyOn(driver as unknown as { getMcpServers: () => unknown[] }, "getMcpServers")
			.mockReturnValue([{ name: "demo", command: "node", args: [] }]);
		const sendRpc = vi
			.spyOn(
				driver as unknown as { sendRpc: (proc: unknown, method: string, params: unknown) => Promise<unknown> },
				"sendRpc",
			)
			.mockResolvedValueOnce({}) // session/resume
			.mockResolvedValueOnce({ sessionId: "forked-sid-002" }); // session/fork

		const newSid = await driver.forkSession("orig-sid-002");

		expect(newSid).toBe("forked-sid-002");
		// MCP 服务列表复用同一份，不重复读盘
		expect(getMcpServers).toHaveBeenCalledTimes(1);
		expect(sendRpc.mock.calls.map((call) => call[1])).toEqual(["session/resume", "session/fork"]);
		expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/resume", {
			sessionId: "orig-sid-002",
			cwd: "/tmp/agy-fork-test",
			mcpServers: [{ name: "demo", command: "node", args: [] }],
		});
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/fork", {
			sessionId: "orig-sid-002",
			cwd: "/tmp/agy-fork-test",
			mcpServers: [{ name: "demo", command: "node", args: [] }],
		});
	});

	it("已加载的会话跳过 session/resume，直接 session/fork", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-fork-test");
		const fakeProc = { pid: 12345 } as unknown as ReturnType<AgyAcpDriver["ensureAcpReady"]>;
		vi.spyOn(driver as unknown as { ensureAcpReady: () => Promise<unknown> }, "ensureAcpReady").mockResolvedValue(
			fakeProc,
		);
		vi.spyOn(driver as unknown as { getMcpServers: () => unknown[] }, "getMcpServers").mockReturnValue([]);
		const sendRpc = vi
			.spyOn(
				driver as unknown as { sendRpc: (proc: unknown, method: string, params: unknown) => Promise<unknown> },
				"sendRpc",
			)
			.mockResolvedValue({ sessionId: "forked-sid-003" });
		driver.loadedSessions.set("orig-sid-003", { cwd: "/tmp/agy-fork-test", modelId: "", effort: "" });

		const newSid = await driver.forkSession("orig-sid-003");

		expect(newSid).toBe("forked-sid-003");
		expect(sendRpc.mock.calls.map((call) => call[1])).toEqual(["session/fork"]);
	});

	it("预 resume 失败不阻断 session/fork", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-fork-test");
		vi.spyOn(driver as unknown as { ensureAcpReady: () => Promise<unknown> }, "ensureAcpReady").mockResolvedValue({});
		vi.spyOn(driver as unknown as { getMcpServers: () => unknown[] }, "getMcpServers").mockReturnValue([]);
		const sendRpc = vi
			.spyOn(
				driver as unknown as { sendRpc: (proc: unknown, method: string, params: unknown) => Promise<unknown> },
				"sendRpc",
			)
			.mockRejectedValueOnce(new Error("resume failed"))
			.mockResolvedValueOnce({ sessionId: "forked-sid-004" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		expect(await driver.forkSession("orig-sid-004")).toBe("forked-sid-004");
		expect(sendRpc.mock.calls.map((call) => call[1])).toEqual(["session/resume", "session/fork"]);
		warn.mockRestore();
	});

	it("空 sessionId 直接返回空字符串且不启动 ACP 进程", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-fork-test");
		const ensureAcpReady = vi.spyOn(driver as unknown as { ensureAcpReady: () => Promise<unknown> }, "ensureAcpReady");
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

	it("存在系统提示词追加时，预 session/resume 与 session/fork 均透传 _meta", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-fork-test");
		driver.setSystemPromptAppendix("keep-fork-prefix");
		const fakeProc = { pid: 12345 } as unknown as ReturnType<AgyAcpDriver["ensureAcpReady"]>;
		vi.spyOn(driver as unknown as { ensureAcpReady: () => Promise<unknown> }, "ensureAcpReady").mockResolvedValue(
			fakeProc,
		);
		vi.spyOn(driver as unknown as { getMcpServers: () => unknown[] }, "getMcpServers").mockReturnValue([]);
		const sendRpc = vi
			.spyOn(
				driver as unknown as { sendRpc: (proc: unknown, method: string, params: unknown) => Promise<unknown> },
				"sendRpc",
			)
			.mockResolvedValueOnce({})
			.mockResolvedValueOnce({ sessionId: "forked-sid-meta" });

		expect(await driver.forkSession("orig-sid-meta")).toBe("forked-sid-meta");
		const expectedMeta = {
			antigravity: {
				systemPrompt: { append: "keep-fork-prefix" },
			},
		};
		expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/resume", {
			sessionId: "orig-sid-meta",
			cwd: "/tmp/agy-fork-test",
			mcpServers: [],
			_meta: expectedMeta,
		});
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/fork", {
			sessionId: "orig-sid-meta",
			cwd: "/tmp/agy-fork-test",
			mcpServers: [],
			_meta: expectedMeta,
		});
	});
});
