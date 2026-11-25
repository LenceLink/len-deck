import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { ClientStateStore } from "../../server/client-state.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import type { AgentDriver } from "../../server/universal/driver-base.js";
import type { ServerMessage } from "../../server/protocol.js";

function createTestSession(opts: {
	agyNativeRollback: boolean;
	revertToTurn?: AgentDriver["revertToTurn"];
}) {
	const testAgentDir = mkdtempSync(join(tmpdir(), "pi-rb-agent-"));
	const testDataDir = mkdtempSync(join(tmpdir(), "pi-rb-data-"));
	const store = new UniversalSessionStore(testDataDir);
	const stateStore = new ClientStateStore(join(testDataDir, "client-state.json"));
	vi.spyOn(stateStore, "getSettingsSnapshot").mockReturnValue({ agyNativeRollback: opts.agyNativeRollback } as never);

	const emitted: ServerMessage[] = [];
	const driver = {
		id: "agy-acp",
		name: "agy-acp",
		revertToTurn: opts.revertToTurn,
		start: vi.fn(),
		prompt: vi.fn(),
		abort: vi.fn(),
		dispose: vi.fn(),
		setModel: vi.fn(),
		listModels: vi.fn().mockResolvedValue([]),
	} as unknown as AgentDriver;

	const session = new UniversalSession({
		clientId: "test-client",
		cwd: testDataDir,
		agentDir: testAgentDir,
		engine: "agy",
		stateStore,
		send: (msg) => emitted.push(msg),
		store,
		driver,
	});

	const notices = () =>
		emitted
			.filter((m): m is Extract<ServerMessage, { type: "notice" }> => m.type === "notice")
			.map((m) => ({ level: m.level, message: (m as { text?: string; message?: string }).text ?? m.message ?? "" }));

	return { session, testAgentDir, testDataDir, notices };
}

describe("UniversalSession.rollbackSession 原生回滚同步", () => {
	const cleanups: Array<{ session: UniversalSession; dirs: string[] }> = [];

	afterEach(() => {
		while (cleanups.length > 0) {
			const item = cleanups.pop()!;
			item.session.dispose();
			for (const dir of item.dirs) {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("开启 agyNativeRollback 回退到 user 消息时调用 revertToTurn(inclusive=false) 并重置水位", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: true });
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: true, revertToTurn });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (session as unknown as { activeConv: { id: string; driverSessionId?: string; agySyncedStep?: number; messages: unknown[] } }).activeConv;
		conv.driverSessionId = "driver-sid-1";
		conv.agySyncedStep = 12;
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "你好！" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "读取文件" }], timestamp: 2000 },
			{ id: "a-2", role: "assistant", content: [{ type: "text", text: "已读取" }], timestamp: 2001 },
		];

		await session.rollbackSession("u-2");

		expect(revertToTurn).toHaveBeenCalledTimes(1);
		expect(revertToTurn).toHaveBeenCalledWith("driver-sid-1", {
			messageId: "u-2",
			userTurnIndex: 1,
			messageTimestamp: 2000,
			messageText: "读取文件",
			inclusive: false,
		});
		expect(conv.messages).toHaveLength(2);
		expect(conv.agySyncedStep).toBe(-1);
		expect(conv.driverSessionId).toBe("driver-sid-1");
	});

	it("开启 agyNativeRollback 回退到 assistant 消息时保留前置 user 并传 inclusive=true", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: true });
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: true, revertToTurn });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (session as unknown as { activeConv: { driverSessionId?: string; messages: unknown[] } }).activeConv;
		conv.driverSessionId = "driver-sid-2";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "问题1" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "回答1" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "问题2" }], timestamp: 2000 },
			{ id: "a-2", role: "assistant", content: [{ type: "text", text: "回答2" }], timestamp: 2001 },
		];

		await session.rollbackSession("a-2");

		expect(revertToTurn).toHaveBeenCalledTimes(1);
		expect(revertToTurn).toHaveBeenCalledWith("driver-sid-2", {
			messageId: "u-2",
			userTurnIndex: 1,
			messageTimestamp: 2000,
			messageText: "问题2",
			inclusive: true,
		});
		expect(conv.messages).toHaveLength(3);
	});

	it("回退到第 0 条消息时直接重置 driverSessionId 且不调用 revertToTurn", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: true });
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: true, revertToTurn });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (session as unknown as { activeConv: { driverSessionId?: string; messages: unknown[] } }).activeConv;
		conv.driverSessionId = "driver-sid-3";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "你好！" }], timestamp: 1001 },
		];

		await session.rollbackSession("u-1");

		expect(revertToTurn).not.toHaveBeenCalled();
		expect(conv.driverSessionId).toBeUndefined();
		expect(conv.messages).toHaveLength(0);
	});

	it("revertToTurn 失败时保留原消息不截断并输出错误提示", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: false, reason: "step missing" });
		const { session, testAgentDir, testDataDir, notices } = createTestSession({ agyNativeRollback: true, revertToTurn });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (session as unknown as { activeConv: { driverSessionId?: string; messages: unknown[] } }).activeConv;
		conv.driverSessionId = "driver-sid-4";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "你好！" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
		];

		await session.rollbackSession("u-2");

		expect(conv.messages).toHaveLength(3);
		expect(notices().some((n) => n.level === "error" && n.message.includes("step missing"))).toBe(true);
	});

	it("未开启 agyNativeRollback 时清空 driverSessionId 避免旧上下文残留", async () => {
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: false });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (session as unknown as { activeConv: { driverSessionId?: string; messages: unknown[] } }).activeConv;
		conv.driverSessionId = "driver-sid-5";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "你好！" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
		];

		await session.rollbackSession("u-2");

		expect(conv.driverSessionId).toBeUndefined();
		expect(conv.messages).toHaveLength(2);
	});
});

describe("AgyAcpDriver.resolveRevertStepIndex 多次回滚重复 step_index 覆盖", () => {
	const testSid = `test-revert-step-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const brainDir = join(homedir(), ".gemini", "antigravity-cli", "brain", testSid);

	afterEach(() => {
		rmSync(brainDir, { recursive: true, force: true });
	});

	it("同一 step_index 重复出现时覆盖为最新分支并支持 inclusive", () => {
		const logsDir = join(brainDir, ".system_generated", "logs");
		mkdirSync(logsDir, { recursive: true });
		const rows = [
			{ step_index: 0, type: "USER_INPUT", created_at: "2026-11-25T14:00:00Z", content: "<USER_REQUEST>\n你是谁\n</USER_REQUEST>" },
			{ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-25T14:00:01Z" },
			{ step_index: 2, type: "USER_INPUT", created_at: "2026-11-25T14:01:00Z", content: "<USER_REQUEST>\n旧消息A\n</USER_REQUEST>" },
			{ step_index: 4, type: "USER_INPUT", created_at: "2026-11-25T14:02:00Z", content: "<USER_REQUEST>\n旧消息B\n</USER_REQUEST>" },
			// 回滚后重跑：step_index 2 被新分支重写，旧 step_index 4 应被清理
			{ step_index: 2, type: "USER_INPUT", created_at: "2026-11-25T14:05:00Z", content: "<USER_REQUEST>\n新消息A\n</USER_REQUEST>" },
			{ step_index: 3, type: "PLANNER_RESPONSE", created_at: "2026-11-25T14:05:01Z" },
		];
		writeFileSync(join(logsDir, "transcript.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

		const driver = new AgyAcpDriver({ cwd: "/tmp", model: "default" });
		const resolver = (driver as unknown as {
			resolveRevertStepIndex: (
				sid: string,
				opts: { messageId: string; userTurnIndex: number; messageTimestamp?: number; messageText?: string; inclusive?: boolean },
			) => number | null;
		}).resolveRevertStepIndex.bind(driver);

		// 新消息A 位于 step_index 2 -> inclusive=false 应返回 1，inclusive=true 应返回 2
		expect(resolver(testSid, { messageId: "u-new", userTurnIndex: 1, messageText: "新消息A" })).toBe(1);
		expect(resolver(testSid, { messageId: "u-new", userTurnIndex: 1, messageText: "新消息A", inclusive: true })).toBe(2);
		// 旧消息B 已被新分支覆盖清理，不应再被索引 2 误命中
		expect(resolver(testSid, { messageId: "u-old", userTurnIndex: 2, messageText: "旧消息B" })).toBeNull();
	});
});
