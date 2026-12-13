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

	it("越界后 session/load 刷新游标失败时返回失败", async () => {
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

		expect(res).toEqual({ ok: false, reason: "session load failed" });
		warn.mockRestore();
	});
});
