import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";

function createDriverStub(fetchImpl: typeof fetch) {
	const driver = new AgyAcpDriver("/tmp/agy-revert-test");
	const fakeProc = { pid: 12345 } as unknown;
	vi.spyOn(driver as unknown as { resolveRevertStepIndex: () => number }, "resolveRevertStepIndex").mockReturnValue(74);
	vi.spyOn(driver as unknown as { ensureAcpReady: () => Promise<unknown> }, "ensureAcpReady").mockResolvedValue(
		fakeProc,
	);
	vi.spyOn(
		driver as unknown as { discoverConnectRpcPort: () => Promise<number> },
		"discoverConnectRpcPort",
	).mockResolvedValue(18999);
	vi.spyOn(driver as unknown as { getMcpServers: () => unknown[] }, "getMcpServers").mockReturnValue([]);
	const sendRpc = vi
		.spyOn(
			driver as unknown as { sendRpc: (proc: unknown, method: string, params: unknown) => Promise<unknown> },
			"sendRpc",
		)
		.mockResolvedValue({});
	vi.stubGlobal("fetch", fetchImpl);
	return { driver, fakeProc, sendRpc };
}

describe("agy-acp revertToTurn step_index out of bounds 兜底", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("RevertToCascadeStep 返回 step_index out of bounds 时静默重载游标并幂等返回 ok", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response('{"code":"unknown","message":"step_index out of bounds: 74"}', { status: 500 }));
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const res = await driver.revertToTurn("sid-oob-1", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: true });
		expect(sendRpc).toHaveBeenCalledWith(fakeProc, "session/load", {
			sessionId: "sid-oob-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		const internal = driver as unknown as {
			activeSessionId: string | null;
			loadedSessions: Map<string, unknown>;
			suppressReplaySessionIds: Set<string>;
		};
		expect(internal.activeSessionId).toBe("sid-oob-1");
		expect(internal.loadedSessions.has("sid-oob-1")).toBe(true);
		expect(internal.suppressReplaySessionIds.has("sid-oob-1")).toBe(false);
		warn.mockRestore();
	});

	it("非越界的 HTTP 500 仍返回失败原因且不吞错", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response('{"code":"internal","message":"database locked"}', { status: 500 }));
		const { driver, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.loadedSessions.set("sid-err-1", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const res = await driver.revertToTurn("sid-err-1", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res.ok).toBe(false);
		expect(res.reason).toContain("HTTP 500");
		expect(res.reason).toContain("database locked");
		expect(sendRpc).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("端口已存在但会话未加载时先 session/resume 再调用 RevertToCascadeStep", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);

		const res = await driver.revertToTurn("sid-cold-1", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: true });
		expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/resume", {
			sessionId: "sid-cold-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/load", {
			sessionId: "sid-cold-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("RevertToCascadeStep 返回 run state not found 时重新 resume 并重试一次", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response('{"code":"unknown","message":"run state not found (error ID: abc)"}', { status: 500 }),
			)
			.mockResolvedValueOnce(new Response("{}", { status: 200 }));
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.loadedSessions.set("sid-stale-1", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });

		const res = await driver.revertToTurn("sid-stale-1", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: true });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/resume", {
			sessionId: "sid-stale-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/load", {
			sessionId: "sid-stale-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
	});

	it("RevertToCascadeStep 连续两次返回 run state not found 时退避重试直至成功", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response('{"code":"unknown","message":"run state not found (error ID: abc1)"}', { status: 500 }),
			)
			.mockResolvedValueOnce(
				new Response('{"code":"unknown","message":"run state not found (error ID: abc2)"}', { status: 500 }),
			)
			.mockResolvedValueOnce(new Response("{}", { status: 200 }));
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.loadedSessions.set("sid-stale-2", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });

		const res = await driver.revertToTurn("sid-stale-2", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: true });
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/resume", {
			sessionId: "sid-stale-2",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/load", {
			sessionId: "sid-stale-2",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
	});

	it("越界后 session/load 刷新游标失败时返回 mutated=true 供上层继续截断并解绑", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response('{"code":"unknown","message":"step_index out of bounds: 74"}', { status: 500 }));
		const { driver, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		sendRpc.mockRejectedValue(new Error("session load failed"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const res = await driver.revertToTurn("sid-oob-fail", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		// 底层 cascade 已被裁剪，只是游标没刷新成功：必须标 mutated，让上层截断本地并重建上下文
		expect(res).toEqual({ ok: false, reason: "session load failed", mutated: true });
		warn.mockRestore();
	});

	it("RevertToCascadeStep 返回 HTTP 200 后 session/load 失败时返回 mutated=true", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		// 预先登记已加载，跳过 pre-resume，让唯一的 sendRpc 调用就是回滚后的 session/load
		driver.loadedSessions.set("sid-200-load-fail", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockRejectedValue(new Error("session load failed"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const res = await driver.revertToTurn("sid-200-load-fail", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: false, reason: "session load failed", mutated: true });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(sendRpc).toHaveBeenCalledTimes(1);
		expect(sendRpc).toHaveBeenCalledWith(fakeProc, "session/load", {
			sessionId: "sid-200-load-fail",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		warn.mockRestore();
	});

	it("存在系统提示词追加时，revertToTurn 的 session/resume 与 session/load 均透传 _meta", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.setSystemPromptAppendix("keep-prefix-cache");

		const res = await driver.revertToTurn("sid-meta-1", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		const expectedMeta = {
			antigravity: {
				systemPrompt: { append: "keep-prefix-cache" },
			},
		};
		expect(res).toEqual({ ok: true });
		expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/resume", {
			sessionId: "sid-meta-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: expectedMeta,
		});
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/load", {
			sessionId: "sid-meta-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: expectedMeta,
		});
	});
});
