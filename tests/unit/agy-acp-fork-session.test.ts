import { describe, expect, it, vi } from "vitest";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import {
	AgyConnectRpcCache,
	executeAgyAcpFork,
	type AgyHistoryContext,
} from "../../server/universal/drivers/agy-acp-history.js";

const CWD = "/tmp/agy-fork-test";

function createHistoryContext(
	requestImpl: (method: string, params: any) => Promise<any>,
	opts: { mcpServers?: any[]; buildMeta?: () => Record<string, unknown> | undefined } = {},
) {
	let activeSessionId: string | null = null;
	const connection = {
		pid: 12345,
		request: vi.fn((method: string, params: any, _timeoutMs?: number) => requestImpl(method, params)),
	} as any;
	const ensureConnection = vi.fn(async () => connection);
	const getMcpServers = vi.fn(() => opts.mcpServers ?? [{ name: "demo", command: "node", args: [] }]);
	const ctx: AgyHistoryContext = {
		cwd: CWD,
		loadedSessions: new Map(),
		suppressReplaySessionIds: new Set(),
		connectRpc: new AgyConnectRpcCache(),
		getActiveSessionId: () => activeSessionId,
		setActiveSessionId: (sid) => {
			activeSessionId = sid;
		},
		getAgentVersion: () => null,
		ensureConnection,
		getMcpServers,
		buildSystemPromptMeta: () => opts.buildMeta?.(),
		markSessionLoaded: vi.fn(),
	};
	return { ctx, connection, ensureConnection, getMcpServers, getActive: () => activeSessionId };
}

describe("agy-acp 原生 session/fork", () => {
	it("调用 session/fork 返回新 sessionId 并登记到 loadedSessions 与 activeSessionId", async () => {
		const { ctx, connection, ensureConnection, getMcpServers, getActive } = createHistoryContext(async (method) => {
			expect(method).toBe("session/fork");
			return { sessionId: "  forked-sid-001  " };
		});

		const newSid = await executeAgyAcpFork(ctx, "orig-sid-001");

		expect(newSid).toBe("forked-sid-001");
		expect(ensureConnection).toHaveBeenCalledTimes(1);
		expect(getMcpServers).toHaveBeenCalledTimes(1);
		expect(connection.request).toHaveBeenCalledWith(
			"session/fork",
			{
				sessionId: "orig-sid-001",
				cwd: CWD,
				mcpServers: [{ name: "demo", command: "node", args: [] }],
			},
			30_000,
		);
		expect(getActive()).toBe("forked-sid-001");
		expect(ctx.loadedSessions.get("forked-sid-001")).toEqual({
			cwd: CWD,
			modelId: "",
			effort: "",
		});
	});

	it("未加载过的会话先 session/resume 预恢复，再 session/fork", async () => {
		const methods: string[] = [];
		const { ctx, connection, getMcpServers } = createHistoryContext(async (method) => {
			methods.push(method);
			return method === "session/resume" ? {} : { sessionId: "forked-sid-002" };
		});

		const newSid = await executeAgyAcpFork(ctx, "orig-sid-002");

		expect(newSid).toBe("forked-sid-002");
		// MCP 服务列表复用同一份，不重复读盘
		expect(getMcpServers).toHaveBeenCalledTimes(1);
		expect(methods).toEqual(["session/resume", "session/fork"]);
		expect(connection.request).toHaveBeenNthCalledWith(
			1,
			"session/resume",
			{
				sessionId: "orig-sid-002",
				cwd: CWD,
				mcpServers: [{ name: "demo", command: "node", args: [] }],
			},
			30_000,
		);
		expect(connection.request).toHaveBeenNthCalledWith(
			2,
			"session/fork",
			{
				sessionId: "orig-sid-002",
				cwd: CWD,
				mcpServers: [{ name: "demo", command: "node", args: [] }],
			},
			30_000,
		);
	});

	it("已加载的会话跳过 session/resume，直接 session/fork", async () => {
		const methods: string[] = [];
		const { ctx, connection } = createHistoryContext(
			async (method) => {
				methods.push(method);
				return { sessionId: "forked-sid-003" };
			},
			{ mcpServers: [] },
		);
		ctx.loadedSessions.set("orig-sid-003", { cwd: CWD, modelId: "", effort: "" });

		const newSid = await executeAgyAcpFork(ctx, "orig-sid-003");

		expect(newSid).toBe("forked-sid-003");
		expect(methods).toEqual(["session/fork"]);
		expect(connection.request).toHaveBeenCalledTimes(1);
	});

	it("预 resume 失败不阻断 session/fork", async () => {
		const methods: string[] = [];
		const { ctx } = createHistoryContext(
			async (method) => {
				methods.push(method);
				if (method === "session/resume") throw new Error("resume failed");
				return { sessionId: "forked-sid-004" };
			},
			{ mcpServers: [] },
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		expect(await executeAgyAcpFork(ctx, "orig-sid-004")).toBe("forked-sid-004");
		expect(methods).toEqual(["session/resume", "session/fork"]);
		warn.mockRestore();
	});

	it("空 sessionId 直接返回空字符串且不启动 ACP 进程", async () => {
		const { ctx, ensureConnection } = createHistoryContext(async () => ({}));
		expect(await executeAgyAcpFork(ctx, "   ")).toBe("");
		expect(ensureConnection).not.toHaveBeenCalled();
	});

	it("RPC 异常时记录警告并返回空字符串以便上层降级", async () => {
		const { ctx } = createHistoryContext(
			async () => {
				throw new Error("session not found");
			},
			{ mcpServers: [] },
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		expect(await executeAgyAcpFork(ctx, "missing-sid")).toBe("");
		expect(warn).toHaveBeenCalledWith("[agy-acp] forkSession failed:", "session not found");
		warn.mockRestore();
	});

	it("存在系统提示词追加时，预 session/resume 与 session/fork 均透传 _meta", async () => {
		const driver = new AgyAcpDriver(CWD);
		driver.setSystemPromptAppendix("keep-fork-prefix");
		const { ctx, connection } = createHistoryContext(
			async (method) => {
				return method === "session/resume" ? {} : { sessionId: "forked-sid-meta" };
			},
			{
				mcpServers: [],
				buildMeta: () => (driver as any).buildSystemPromptMeta(),
			},
		);

		expect(await executeAgyAcpFork(ctx, "orig-sid-meta")).toBe("forked-sid-meta");
		const expectedMeta = {
			antigravity: {
				systemPrompt: { append: "keep-fork-prefix" },
			},
		};
		expect(connection.request).toHaveBeenNthCalledWith(
			1,
			"session/resume",
			{
				sessionId: "orig-sid-meta",
				cwd: CWD,
				mcpServers: [],
				_meta: expectedMeta,
			},
			30_000,
		);
		expect(connection.request).toHaveBeenNthCalledWith(
			2,
			"session/fork",
			{
				sessionId: "orig-sid-meta",
				cwd: CWD,
				mcpServers: [],
				_meta: expectedMeta,
			},
			30_000,
		);
	});
});
