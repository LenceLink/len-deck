import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import { attachFakePersistentConnection } from "../helpers/agy-acp-test-harness.js";

function createDriverStub(
	fetchImpl?: typeof fetch,
	opts?: { pid?: number; revertStepIndex?: number | "noop" | null; connectPort?: number | null },
) {
	const driver = new AgyAcpDriver("/tmp/agy-revert-test");
	const d = driver as any;
	const { proc: fakeProc, connection } = attachFakePersistentConnection(driver);
	const pid = opts?.pid ?? 12345;
	fakeProc.pid = pid;
	connection.pid = pid;
	connection.request = (method: string, params: unknown) => d.sendRpc(fakeProc, method, params);
	vi.spyOn(d, "ensurePersistentConnection").mockResolvedValue(connection);
	vi.spyOn(d, "getMcpServers").mockReturnValue([]);
	const origHistoryContext = d.historyContext.bind(driver);
	if (opts?.revertStepIndex !== undefined || opts === undefined) {
		const stepValue = opts === undefined ? 74 : opts.revertStepIndex;
		vi.spyOn(d, "historyContext").mockImplementation(() => ({
			...origHistoryContext(),
			resolveRevertStepIndex: () => stepValue,
		}));
	}
	if (opts?.connectPort !== undefined) {
		vi.spyOn(d.connectRpcCache, "discover").mockResolvedValue(opts.connectPort);
	} else if (opts === undefined) {
		vi.spyOn(d.connectRpcCache, "discover").mockResolvedValue(18999);
	}
	const sendRpc = vi.spyOn(d, "sendRpc").mockResolvedValue({});
	if (fetchImpl) vi.stubGlobal("fetch", fetchImpl);
	return { driver, fakeProc, connection, sendRpc };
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
			loadedSessions: Map<string, unknown>;
			suppressReplaySessionIds: Set<string>;
		};
		expect(driver.getActiveSessionId()).toBe("sid-oob-1");
		expect(internal.loadedSessions.has("sid-oob-1")).toBe(true);
		expect(internal.suppressReplaySessionIds.has("sid-oob-1")).toBe(false);
		warn.mockRestore();
	});

	it("非越界的 HTTP 500 仍返回失败原因且不吞错", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response('{"code":"internal","message":"database locked"}', { status: 500 }));
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.loadedSessions.set("sid-err-1", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const res = await driver.revertToTurn("sid-err-1", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res.ok).toBe(false);
		expect(res.reason).toContain("HTTP 500");
		expect(res.reason).toContain("database locked");
		// session/fork 返回空对象后回退到 ConnectRPC，且失败后不再调 session/load
		expect(sendRpc).toHaveBeenCalledTimes(1);
		expect(sendRpc).toHaveBeenCalledWith(fakeProc, "session/fork", {
			sessionId: "sid-err-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: { jetbrains: { air: { fork: { messageId: "step-74" } } } },
		});
		warn.mockRestore();
	});

	it("端口已存在但会话未加载时先 session/resume 再回退调用 RevertToCascadeStep", async () => {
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
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/fork", {
			sessionId: "sid-cold-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: { jetbrains: { air: { fork: { messageId: "step-74" } } } },
		});
		expect(sendRpc).toHaveBeenNthCalledWith(3, fakeProc, "session/load", {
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
		expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/fork", {
			sessionId: "sid-stale-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: { jetbrains: { air: { fork: { messageId: "step-74" } } } },
		});
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/resume", {
			sessionId: "sid-stale-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		expect(sendRpc).toHaveBeenNthCalledWith(3, fakeProc, "session/load", {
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
		expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/fork", {
			sessionId: "sid-stale-2",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: { jetbrains: { air: { fork: { messageId: "step-74" } } } },
		});
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/resume", {
			sessionId: "sid-stale-2",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		expect(sendRpc).toHaveBeenNthCalledWith(3, fakeProc, "session/load", {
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
		driver.loadedSessions.set("sid-oob-fail", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("session load failed"));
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
		// 预先登记已加载，跳过 pre-resume；第 1 次 session/fork 返回空触发回退，第 2 次 session/load 失败
		driver.loadedSessions.set("sid-200-load-fail", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("session load failed"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const res = await driver.revertToTurn("sid-200-load-fail", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: false, reason: "session load failed", mutated: true });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(sendRpc).toHaveBeenCalledTimes(2);
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/load", {
			sessionId: "sid-200-load-fail",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
		warn.mockRestore();
	});

	it("存在系统提示词追加时，revertToTurn 的 session/resume、session/fork 与 session/load 均透传 _meta", async () => {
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
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/fork", {
			sessionId: "sid-meta-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: {
				...expectedMeta,
				jetbrains: { air: { fork: { messageId: "step-74" } } },
			},
		});
		expect(sendRpc).toHaveBeenNthCalledWith(3, fakeProc, "session/load", {
			sessionId: "sid-meta-1",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: expectedMeta,
		});
	});
});

describe("agy-acp revertToTurn 优先走原生按轮次 session/fork", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("session/fork 返回新 sessionId 时直接返回 newSessionId 且不触发 ConnectRPC fetch", async () => {
		const fetchMock = vi.fn();
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.setSystemPromptAppendix("keep-prefix");
		(driver as any).sessionId = "sid-fork-src";
		driver.loadedSessions.set("sid-fork-src", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockResolvedValueOnce({ sessionId: "  sid-fork-new-1  " });

		const res = await driver.revertToTurn("sid-fork-src", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: true, newSessionId: "sid-fork-new-1" });
		expect(fetchMock).not.toHaveBeenCalled();
		expect(sendRpc).toHaveBeenCalledTimes(1);
		expect(sendRpc).toHaveBeenCalledWith(fakeProc, "session/fork", {
			sessionId: "sid-fork-src",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
			_meta: {
				antigravity: { systemPrompt: { append: "keep-prefix" } },
				jetbrains: { air: { fork: { messageId: "step-74" } } },
			},
		});
		const internal = driver as unknown as {
			loadedSessions: Map<string, unknown>;
		};
		expect(driver.getActiveSessionId()).toBe("sid-fork-new-1");
		expect(internal.loadedSessions.has("sid-fork-new-1")).toBe(true);
	});

	it("session/fork 返回 run state not found 时先 resume 再退避重试直至成功", async () => {
		const fetchMock = vi.fn();
		const { driver, fakeProc, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.loadedSessions.set("sid-fork-retry", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc
			.mockRejectedValueOnce(new Error("run state not found"))
			.mockResolvedValueOnce({}) // session/resume
			.mockResolvedValueOnce({ sessionId: "sid-fork-retried" });

		const res = await driver.revertToTurn("sid-fork-retry", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: true, newSessionId: "sid-fork-retried" });
		expect(fetchMock).not.toHaveBeenCalled();
		expect(sendRpc.mock.calls.map((c) => c[1])).toEqual(["session/fork", "session/resume", "session/fork"]);
		expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/resume", {
			sessionId: "sid-fork-retry",
			cwd: "/tmp/agy-revert-test",
			mcpServers: [],
		});
	});

	it("旧版 agy 返回 -32601 Method not found 时回退到 ConnectRPC", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
		const { driver, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.loadedSessions.set("sid-old-agy", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockRejectedValueOnce(new Error("RPC error -32601: Method not found")).mockResolvedValueOnce({}); // session/load

		const res = await driver.revertToTurn("sid-old-agy", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res).toEqual({ ok: true });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("session/fork 报非回退类参数错误时直接失败且不走 ConnectRPC", async () => {
		const fetchMock = vi.fn();
		const { driver, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch);
		driver.loadedSessions.set("sid-bad-arg", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockRejectedValueOnce(new Error("RPC error -32602: unknown messageId"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const res = await driver.revertToTurn("sid-bad-arg", {
			messageId: "u-1",
			userTurnIndex: 2,
		});

		expect(res.ok).toBe(false);
		expect(res.reason).toContain("unknown messageId");
		expect(fetchMock).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it("ConnectRPC 探测遇到 401 missing CSRF token 时返回明确 CSRF 鉴权提示", async () => {
		const { driver } = createDriverStub(
			vi
				.fn()
				.mockImplementation(() =>
					Promise.resolve(
						new Response('{"code":"unauthenticated","message":"unauthenticated: missing CSRF token"}', { status: 401 }),
					),
				) as unknown as typeof fetch,
			{ pid: 99887, revertStepIndex: 10 },
		);
		vi.spyOn((driver as any).connectRpcCache, "listListeningPorts").mockResolvedValue([36979]);
		driver.loadedSessions.set("sid-csrf-1", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });

		const res = await driver.revertToTurn("sid-csrf-1", {
			messageId: "u-1",
			userTurnIndex: 1,
		});

		expect(res.ok).toBe(false);
		expect(res.reason).toContain("CSRF");
		expect(res.reason).toContain("99887");
	});

	it("连续二次回滚：新分叉会话未生成 transcript.jsonl 时沿 forkSourceMap 追溯祖先并限制 maxStepIndex", async () => {
		const origSid = `test-fork-chain-${Date.now()}`;
		const transcriptDir = join(homedir(), ".gemini", "antigravity-cli", "brain", origSid, ".system_generated", "logs");
		mkdirSync(transcriptDir, { recursive: true });
		try {
			const lines = [
				JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "第一轮" }),
				JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "答1" }),
				JSON.stringify({ step_index: 2, type: "USER_INPUT", content: "第二轮" }),
				JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "答2" }),
				JSON.stringify({ step_index: 4, type: "USER_INPUT", content: "第三轮" }),
				JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "答3" }),
			];
			writeFileSync(join(transcriptDir, "transcript.jsonl"), `${lines.join("\n")}\n`, "utf8");

			const { driver, fakeProc, sendRpc } = createDriverStub(undefined, { pid: 22334 });
			driver.loadedSessions.set(origSid, { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
			sendRpc
				.mockResolvedValueOnce({ sessionId: `${origSid}-fork-1` })
				.mockResolvedValueOnce({ sessionId: `${origSid}-fork-2` });

			// 第一次回滚：丢弃第三轮（step 4），截断到 step-3
			const first = await driver.revertToTurn(origSid, {
				messageId: "u-3",
				userTurnIndex: 2,
				messageText: "第三轮",
			});
			expect(first).toEqual({ ok: true, newSessionId: `${origSid}-fork-1` });
			expect(sendRpc).toHaveBeenNthCalledWith(1, fakeProc, "session/fork", {
				sessionId: origSid,
				cwd: "/tmp/agy-revert-test",
				mcpServers: [],
				_meta: { jetbrains: { air: { fork: { messageId: "step-3" } } } },
			});

			// 第二次连续回滚（fork-1 尚未生成 transcript.jsonl）：丢弃第二轮（step 2），截断到 step-1
			const second = await driver.revertToTurn(`${origSid}-fork-1`, {
				messageId: "u-2",
				userTurnIndex: 1,
				messageText: "第二轮",
			});
			expect(second).toEqual({ ok: true, newSessionId: `${origSid}-fork-2` });
			expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/fork", {
				sessionId: `${origSid}-fork-1`,
				cwd: "/tmp/agy-revert-test",
				mcpServers: [],
				_meta: { jetbrains: { air: { fork: { messageId: "step-1" } } } },
			});
		} finally {
			rmSync(join(homedir(), ".gemini", "antigravity-cli", "brain", origSid), { recursive: true, force: true });
		}
	});

	it("分叉后发新消息生成增量 transcript.jsonl，仍能合并祖先链回滚到分叉前历史步骤且不混入已裁断旧分支", async () => {
		const origSid = `test-fork-post-msg-${Date.now()}`;
		const fork1Sid = `${origSid}-fork-1`;
		const fork2Sid = `${origSid}-fork-2`;
		const origDir = join(homedir(), ".gemini", "antigravity-cli", "brain", origSid, ".system_generated", "logs");
		const fork1Dir = join(homedir(), ".gemini", "antigravity-cli", "brain", fork1Sid, ".system_generated", "logs");
		mkdirSync(origDir, { recursive: true });
		mkdirSync(fork1Dir, { recursive: true });
		try {
			// 原始会话包含 step 0..5（3 轮对话）
			writeFileSync(
				join(origDir, "transcript.jsonl"),
				[
					JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "第一轮", created_at: "2026-12-23T05:43:45Z" }),
					JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: "答1" }),
					JSON.stringify({
						step_index: 2,
						type: "USER_INPUT",
						content: "当前是哪个项目",
						created_at: "2026-12-23T05:44:00Z",
					}),
					JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", content: "答2" }),
					JSON.stringify({
						step_index: 4,
						type: "USER_INPUT",
						content: "被裁掉的旧分支消息",
						created_at: "2026-12-23T05:44:17Z",
					}),
					JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "旧答3" }),
				].join("\n") + "\n",
				"utf8",
			);

			const { driver, fakeProc, sendRpc } = createDriverStub(undefined, { pid: 22335 });
			driver.loadedSessions.set(origSid, { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
			sendRpc.mockResolvedValueOnce({ sessionId: fork1Sid }).mockResolvedValueOnce({ sessionId: fork2Sid });

			// 1. 首次回滚裁掉 step 4..5，截断到 step-3 得到 fork1Sid
			const first = await driver.revertToTurn(origSid, {
				messageId: "u-cut",
				userTurnIndex: 2,
				messageText: "被裁掉的旧分支消息",
			});
			expect(first).toEqual({ ok: true, newSessionId: fork1Sid });

			// 2. 模拟用户在 fork1Sid 发了新消息，agy 只把分叉后的新步骤（step 4..5）写入 fork1 的增量 transcript.jsonl
			writeFileSync(
				join(fork1Dir, "transcript.jsonl"),
				[
					JSON.stringify({ step_index: 4, type: "USER_INPUT", content: "你好", created_at: "2026-12-23T05:46:53Z" }),
					JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "你好！我在。" }),
				].join("\n") + "\n",
				"utf8",
			);

			// 3. 在 fork1Sid 上尝试回滚到更早的第 1 轮“当前是哪个项目”（位于祖先 origSid 的 step 2）
			const second = await driver.revertToTurn(fork1Sid, {
				messageId: "u-1798004640304-cc44d6",
				userTurnIndex: 1,
				messageText: "当前是哪个项目",
			});
			expect(second).toEqual({ ok: true, newSessionId: fork2Sid });
			expect(sendRpc).toHaveBeenNthCalledWith(2, fakeProc, "session/fork", {
				sessionId: fork1Sid,
				cwd: "/tmp/agy-revert-test",
				mcpServers: [],
				_meta: { jetbrains: { air: { fork: { messageId: "step-1" } } } },
			});

			// 4. 祖先中被裁掉的“被裁掉的旧分支消息”绝不会泄漏到 fork2Sid 中被误命中
			const stale = await driver.revertToTurn(fork2Sid, {
				messageId: "u-stale",
				userTurnIndex: 99,
				messageText: "被裁掉的旧分支消息",
				inclusive: true,
			});
			expect(stale.ok).toBe(false);
		} finally {
			rmSync(join(homedir(), ".gemini", "antigravity-cli", "brain", origSid), { recursive: true, force: true });
			rmSync(join(homedir(), ".gemini", "antigravity-cli", "brain", fork1Sid), { recursive: true, force: true });
		}
	});

	it("已知 agy 版本低于 1.6.0 时跳过 session/fork 直接走 ConnectRPC，防止旧版静默全量 fork 造成假回滚", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
		const { driver, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch, {
			pid: 55667,
			revertStepIndex: 2,
			connectPort: 42123,
		});
		(driver as unknown as { agentVersion: string | null }).agentVersion = "1.5.9";
		driver.loadedSessions.set("sid-old-ver", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });

		const res = await driver.revertToTurn("sid-old-ver", {
			messageId: "u-2",
			userTurnIndex: 1,
		});

		expect(res).toEqual({ ok: true });
		expect(sendRpc.mock.calls.some(([, method]) => method === "session/fork")).toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("session/fork 返回普通业务错误（含 unsupported model）时直接失败且不误回退 ConnectRPC", async () => {
		const fetchMock = vi.fn();
		const { driver, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch, {
			pid: 55668,
			revertStepIndex: 2,
		});
		driver.loadedSessions.set("sid-biz-err", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockRejectedValueOnce(new Error("ACP session/fork failed: unsupported model"));

		const res = await driver.revertToTurn("sid-biz-err", {
			messageId: "u-2",
			userTurnIndex: 1,
		});

		expect(res.ok).toBe(false);
		expect(res.reason).toContain("unsupported model");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("session/fork 连续返回 run state not found 重试耗尽时透出真实错误，不伪报未返回新会话 ID", async () => {
		const fetchMock = vi.fn();
		const { driver, sendRpc } = createDriverStub(fetchMock as unknown as typeof fetch, {
			pid: 55669,
			revertStepIndex: 2,
		});
		driver.loadedSessions.set("sid-exhaust", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockImplementation(async (_proc, method) => {
			if (method === "session/resume") return {};
			throw new Error("internal: run state not found for cascade sid-exhaust");
		});

		const res = await driver.revertToTurn("sid-exhaust", {
			messageId: "u-2",
			userTurnIndex: 1,
		});

		expect(res.ok).toBe(false);
		expect(res.reason).toContain("run state not found");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("后台会话 fork 回滚成功时清理旧 loadedSessions 且不抢占前台 activeSessionId", async () => {
		const { driver, sendRpc } = createDriverStub(undefined, { pid: 55670, revertStepIndex: 2 });
		(driver as any).sessionId = "sid-foreground";
		driver.loadedSessions.set("sid-bg-old", { cwd: "/tmp/agy-revert-test", modelId: "", effort: "" });
		sendRpc.mockResolvedValueOnce({ sessionId: "sid-bg-new" });

		const res = await driver.revertToTurn("sid-bg-old", {
			messageId: "u-2",
			userTurnIndex: 1,
		});

		expect(res).toEqual({ ok: true, newSessionId: "sid-bg-new" });
		expect(driver.getActiveSessionId()).toBe("sid-foreground");
		expect(driver.loadedSessions.has("sid-bg-old")).toBe(false);
		expect(driver.loadedSessions.has("sid-bg-new")).toBe(true);
	});
});
