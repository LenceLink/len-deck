import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { ClientStateStore } from "../../server/client-state.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import { resolveRevertStepIndex } from "../../server/universal/drivers/agy-acp-history.js";
import type { BaseAgentDriver } from "../../server/universal/driver-base.js";
import type { ServerMessage } from "../../server/protocol.js";

function createTestSession(opts: { agyNativeRollback: boolean; revertToTurn?: BaseAgentDriver["revertToTurn"] }) {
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
		// dispose() 末尾会用 getCwd() 推导 driver 槽位键，假体必须提供
		getCwd: () => testDataDir,
	} as unknown as BaseAgentDriver;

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
			.map((m) => ({ level: m.level, message: m.text }));

	return { session, testAgentDir, testDataDir, notices, emitted };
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

		const conv = (
			session as unknown as {
				activeConv: { id: string; driverSessionId?: string; agySyncedStep?: number; messages: unknown[] };
			}
		).activeConv;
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

	it("revertToTurn 返回 newSessionId 时原地换绑 driverSessionId 并清理旧指纹", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: true, newSessionId: "driver-sid-forked-1" });
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: true, revertToTurn });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: {
					id: string;
					driverSessionId?: string;
					agySyncedStep?: number;
					agyTranscriptFingerprint?: string;
					messages: unknown[];
				};
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-orig";
		conv.agySyncedStep = 12;
		conv.agyTranscriptFingerprint = "old-fp-123";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "你好！" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "读取文件" }], timestamp: 2000 },
			{ id: "a-2", role: "assistant", content: [{ type: "text", text: "已读取" }], timestamp: 2001 },
		];

		await session.rollbackSession("u-2");

		expect(conv.driverSessionId).toBe("driver-sid-forked-1");
		expect(conv.agySyncedStep).toBe(-1);
		expect(conv.agyTranscriptFingerprint).toBeUndefined();
		expect(conv.messages).toHaveLength(2);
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
		const { session, testAgentDir, testDataDir, notices } = createTestSession({
			agyNativeRollback: true,
			revertToTurn,
		});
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

	it("rollbackSession 截断后按剩余消息重算 stats，回滚到第 0 条时清零", async () => {
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: false });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: {
					messages: Array<Record<string, unknown>>;
					stats?: {
						tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
						cost: number;
						contextUsage: { tokens: number | null; contextWindow: number; percent: number | null };
					};
					turnTiming?: unknown;
				};
			}
		).activeConv;

		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一句" }], timestamp: 1000 },
			{
				id: "a-1",
				role: "assistant",
				content: [{ type: "text", text: "答1" }],
				timestamp: 1001,
				usage: { inputTokens: 1000, outputTokens: 20, cacheReadTokens: 2000, cacheWriteTokens: 0 },
				stepUsages: [
					{ label: "回复", inputTokens: 1000, outputTokens: 20, cacheReadTokens: 2000, cacheWriteTokens: 0 },
				],
			},
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
			{
				id: "a-2",
				role: "assistant",
				content: [{ type: "text", text: "答2" }],
				timestamp: 2001,
				usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 5000, cacheWriteTokens: 0 },
				stepUsages: [
					{ label: "Bash", inputTokens: 300, outputTokens: 30, cacheReadTokens: 2000, cacheWriteTokens: 0 },
					{ label: "回复", inputTokens: 200, outputTokens: 20, cacheReadTokens: 3000, cacheWriteTokens: 0 },
				],
			},
		];
		conv.stats = {
			tokens: { input: 1500, output: 70, cacheRead: 7000, cacheWrite: 0, total: 8570 },
			cost: 0,
			contextUsage: { tokens: 3220, contextWindow: 1000000, percent: 0 },
		};
		conv.turnTiming = { startedAt: 2000 };

		await session.rollbackSession("u-2");
		expect(conv.stats?.tokens).toEqual({ input: 1000, output: 20, cacheRead: 2000, cacheWrite: 0, total: 3020 });
		expect(conv.stats?.contextUsage.tokens).toBe(3020);
		expect(conv.turnTiming).toBeUndefined();

		await session.rollbackSession("u-1");
		expect(conv.stats?.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
		expect(conv.stats?.contextUsage.tokens).toBeNull();
	});

	it("editMessage 回滚到第 0 条时清零旧 stats，避免新首轮残留回滚前累计缓存与上下文", async () => {
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: false });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: {
					messages: Array<Record<string, unknown>>;
					stats?: {
						tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
						cost: number;
						contextUsage: { tokens: number | null; contextWindow: number; percent: number | null };
					};
				};
			}
		).activeConv;

		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "旧第一句" }], timestamp: 1000 },
			{
				id: "a-1",
				role: "assistant",
				content: [{ type: "text", text: "旧回答" }],
				timestamp: 1001,
				usage: { inputTokens: 16844, outputTokens: 1866, cacheReadTokens: 1153280, cacheWriteTokens: 0 },
			},
		];
		conv.stats = {
			tokens: { input: 16844, output: 1866, cacheRead: 1153280, cacheWrite: 0, total: 1171990 },
			cost: 0,
			contextUsage: { tokens: 57187, contextWindow: 1000000, percent: 6 },
		};

		const promptSpy = vi.spyOn(session as unknown as { prompt: () => Promise<void> }, "prompt").mockResolvedValue();
		await session.editMessage("u-1", "新第一句");

		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(conv.stats?.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
		expect(conv.stats?.contextUsage.tokens).toBeNull();
	});

	it("editMessage 在流式生成中触发时先 abort 再执行回滚与重发", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: true });
		const { session, testAgentDir, testDataDir, notices } = createTestSession({
			agyNativeRollback: true,
			revertToTurn,
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: { id: string; driverSessionId?: string; messages: Array<Record<string, unknown>> };
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-stream";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一句" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
		];

		session.isStreaming = true;
		// isConvStreamingLocal() 同时看 isStreaming 与 turnConvId，两者都置上才算该会话在跑
		(session as unknown as { turnConvId: string }).turnConvId = conv.id;
		const abortSpy = vi.spyOn(session, "abort").mockImplementation(async () => {
			session.isStreaming = false;
		});
		const promptSpy = vi.spyOn(session as unknown as { prompt: () => Promise<void> }, "prompt").mockResolvedValue();

		await session.editMessage("u-2", "修改后的第二句");

		expect(abortSpy).toHaveBeenCalledTimes(1);
		expect(revertToTurn).toHaveBeenCalledTimes(1);
		expect(conv.messages).toHaveLength(2);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(notices().some((n) => n.message.includes("当前轮次正在生成中"))).toBe(false);
	});

	it("editMessage 回滚落盘后异步启动 prompt，不阻塞工作区命令队列导致 60s 超时", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: true });
		const { session, testAgentDir, testDataDir } = createTestSession({
			agyNativeRollback: true,
			revertToTurn,
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: { id: string; driverSessionId?: string; messages: Array<Record<string, unknown>> };
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-long-turn";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一句" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
		];

		let releasePrompt!: () => void;
		const promptSpy = vi.spyOn(session as unknown as { prompt: () => Promise<void> }, "prompt").mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					releasePrompt = resolve;
				}),
		);

		// 即使 prompt() 长期挂起模拟超过 60s 的长回合，editMessage 也应在回滚落盘后立即完成
		await session.editMessage("u-2", "修改后的第二句");

		expect(revertToTurn).toHaveBeenCalledTimes(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		releasePrompt();
	});

	it("editMessage 原生回滚失败时强制回推全量 snapshot 以恢复前端乐观截断", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: false, reason: "step not found" });
		const { session, testAgentDir, testDataDir } = createTestSession({
			agyNativeRollback: true,
			revertToTurn,
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: { driverSessionId?: string; messages: Array<Record<string, unknown>> };
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-fail";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一句" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
		];

		const flushSpy = vi.spyOn(session, "flushSnapshot");
		await session.editMessage("u-2", "修改后的第二句");

		expect(conv.messages).toHaveLength(3);
		expect(flushSpy).toHaveBeenCalledWith(true);
	});

	it("forkSession 分叉消息时按保留消息重算新会话 stats", async () => {
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: false });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const internal = session as unknown as {
			activeConv: {
				id: string;
				messages: Array<Record<string, unknown>>;
				stats?: {
					tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
					cost: number;
					contextUsage: { tokens: number | null; contextWindow: number; percent: number | null };
				};
			};
		};

		internal.activeConv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "Q1" }], timestamp: 1000 },
			{
				id: "a-1",
				role: "assistant",
				content: [{ type: "text", text: "A1" }],
				timestamp: 1001,
				usage: { inputTokens: 400, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 0 },
			},
			{ id: "u-2", role: "user", content: [{ type: "text", text: "Q2" }], timestamp: 2000 },
			{
				id: "a-2",
				role: "assistant",
				content: [{ type: "text", text: "A2" }],
				timestamp: 2001,
				usage: { inputTokens: 600, outputTokens: 20, cacheReadTokens: 3000, cacheWriteTokens: 0 },
			},
		];

		await session.forkSession("u-2", "before");

		expect(internal.activeConv.messages).toHaveLength(2);
		expect(internal.activeConv.stats?.tokens).toEqual({
			input: 400,
			output: 10,
			cacheRead: 1000,
			cacheWrite: 0,
			total: 1410,
		});
		expect(internal.activeConv.stats?.contextUsage.tokens).toBe(1410);
	});

	it("revertToTurn 返回 mutated=true 时解绑底层会话、继续截断并标记重建上下文", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: false, reason: "session load failed", mutated: true });
		const { session, testAgentDir, testDataDir, notices } = createTestSession({
			agyNativeRollback: true,
			revertToTurn,
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: {
					driverSessionId?: string;
					agySyncedStep?: number;
					pendingContextRebuild?: boolean;
					messages: unknown[];
				};
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-mutated";
		conv.agySyncedStep = 9;
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一句" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
		];

		await session.rollbackSession("u-2");

		// 底层已回退，只是游标刷新失败：必须继续截断本地并解绑，避免界面与底层分裂
		expect(conv.messages).toHaveLength(2);
		expect(conv.driverSessionId).toBeUndefined();
		expect(conv.agySyncedStep).toBe(-1);
		expect(conv.pendingContextRebuild).toBe(true);
		const warning = notices().find((n) => n.level === "warning");
		expect(warning?.message).toContain("底层历史已回退");
		expect(warning?.message).toContain("session load failed");
	});

	it("revertToTurn 抛异常时按失败处理（fail-closed，不截断本地消息）", async () => {
		const revertToTurn = vi.fn().mockRejectedValue(new Error("rpc exploded"));
		const { session, testAgentDir, testDataDir, notices } = createTestSession({
			agyNativeRollback: true,
			revertToTurn,
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (session as unknown as { activeConv: { driverSessionId?: string; messages: unknown[] } }).activeConv;
		conv.driverSessionId = "driver-sid-throw";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一句" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
		];

		await session.rollbackSession("u-2");

		expect(conv.messages).toHaveLength(3);
		expect(conv.driverSessionId).toBe("driver-sid-throw");
		expect(notices().some((n) => n.level === "error" && n.message.includes("rpc exploded"))).toBe(true);
	});

	it("editMessage 在 mutated=true 时截断后标记 pendingContextRebuild 并继续重发", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: false, reason: "session load failed", mutated: true });
		const { session, testAgentDir, testDataDir } = createTestSession({
			agyNativeRollback: true,
			revertToTurn,
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: {
					driverSessionId?: string;
					pendingContextRebuild?: boolean;
					messages: Array<Record<string, unknown>>;
				};
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-edit-mutated";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一句" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
		];

		const promptSpy = vi.spyOn(session as unknown as { prompt: () => Promise<void> }, "prompt").mockResolvedValue();
		await session.editMessage("u-2", "修改后的第二句");

		expect(conv.messages).toHaveLength(2);
		expect(conv.driverSessionId).toBeUndefined();
		expect(conv.pendingContextRebuild).toBe(true);
		expect(promptSpy).toHaveBeenCalledTimes(1);
	});

	it("editMessage 截断第二轮重发时先发全量 snapshot 刷新基线，不发 replaceTail 增量帧", async () => {
		const revertToTurn = vi.fn().mockResolvedValue({ ok: true, newSessionId: "driver-sid-reask-2" });
		const { session, testAgentDir, testDataDir, emitted } = createTestSession({
			agyNativeRollback: true,
			revertToTurn,
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: {
					driverSessionId?: string;
					messages: Array<Record<string, unknown>>;
				};
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-reask-1";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一轮" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二轮" }], timestamp: 2000 },
			{ id: "a-2", role: "assistant", content: [{ type: "text", text: "答2" }], timestamp: 2001 },
		];
		// 先推一次 4 条消息基线快照，模拟重发前页面状态
		session.flushSnapshot(true);
		emitted.length = 0;

		const promptSpy = vi
			.spyOn(session as unknown as { prompt: () => Promise<void> }, "prompt")
			.mockImplementation(async () => {
				conv.messages.push({
					id: "u-2-new",
					role: "user",
					content: [{ type: "text", text: "第二轮" }],
					timestamp: 3000,
				});
				session.flushSnapshot();
			});

		await session.editMessage("u-2", "第二轮");

		expect(promptSpy).toHaveBeenCalledTimes(1);
		const snapFrames = emitted.filter((m) => m.type === "snapshot" || m.type === "snapshot_delta");
		expect(snapFrames.length).toBeGreaterThanOrEqual(2);
		// 第一帧必须是截断后的全量 snapshot（保留第一轮 [u-1, a-1]），不能是对 4 条旧基线的 replaceTail=2 增量帧
		expect(snapFrames[0]?.type).toBe("snapshot");
		if (snapFrames[0]?.type === "snapshot") {
			expect(snapFrames[0].state.messages.map((m) => m.id)).toEqual(["u-1", "a-1"]);
		}
		// 紧随其后的 prompt 快照只能是纯追加（无 replaceTail），避免与前端乐观截断叠加
		const badReplaceTail = snapFrames.some((m) => m.type === "snapshot_delta" && (m.replaceTail ?? 0) > 0);
		expect(badReplaceTail).toBe(false);
	});

	it("editMessage 重发首条消息（第 0 条）时先发全量空 snapshot，后续流式首帧正常下发新用户消息不丢失", async () => {
		const { session, testAgentDir, testDataDir, emitted } = createTestSession({
			agyNativeRollback: true,
			revertToTurn: vi.fn().mockResolvedValue({ ok: true }),
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: {
					driverSessionId?: string;
					messages: Array<Record<string, unknown>>;
				};
				isStreaming: boolean;
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-first-1";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "首条提问" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "首条回复" }], timestamp: 1001 },
		];
		session.flushSnapshot(true);
		emitted.length = 0;

		const promptSpy = vi
			.spyOn(session as unknown as { prompt: () => Promise<void> }, "prompt")
			.mockImplementation(async () => {
				conv.messages.push({
					id: "u-1-new",
					role: "user",
					content: [{ type: "text", text: "首条提问" }],
					timestamp: 2000,
				});
				(session as unknown as { isStreaming: boolean }).isStreaming = true;
				session.flushSnapshot();
			});

		await session.editMessage("u-1", "首条提问");

		expect(promptSpy).toHaveBeenCalledTimes(1);
		const snapFrames = emitted.filter((m) => m.type === "snapshot" || m.type === "snapshot_delta");
		expect(snapFrames.length).toBeGreaterThanOrEqual(2);
		// 第一帧必须是截断后的全量空 snapshot
		expect(snapFrames[0]?.type).toBe("snapshot");
		if (snapFrames[0]?.type === "snapshot") {
			expect(snapFrames[0].state.messages).toEqual([]);
		}
		// 第二帧（流式启动）必须把 u-1-new 下发给前端，不能被 canStayDeltaInStream 吞成 appended: []
		const second = snapFrames[1];
		expect(second?.type).toBe("snapshot_delta");
		if (second?.type === "snapshot_delta") {
			expect(second.appended.map((m) => m.id)).toEqual(["u-1-new"]);
		}
	});

	it("rollbackSession 截断后必须递增 convMutationSeq 并推送全量 snapshot", async () => {
		const { session, testAgentDir, testDataDir, emitted } = createTestSession({
			agyNativeRollback: false,
		});
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const internals = session as unknown as {
			activeConv: { messages: Array<Record<string, unknown>> };
			convMutationSeq: number;
		};
		internals.activeConv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一轮" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "第一轮答" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二轮" }], timestamp: 2000 },
			{ id: "a-2", role: "assistant", content: [{ type: "text", text: "第二轮答" }], timestamp: 2001 },
		];
		session.flushSnapshot(true);
		emitted.length = 0;
		const seqBefore = internals.convMutationSeq;

		await session.rollbackSession("u-2");

		expect(internals.convMutationSeq).toBeGreaterThan(seqBefore);
		const snapFrames = emitted.filter((m) => m.type === "snapshot" || m.type === "snapshot_delta");
		expect(snapFrames.some((m) => m.type === "snapshot")).toBe(true);
	});

	it("forkSession 继承分叉点的模型/思考档位/权限模式", async () => {
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: false });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const internal = session as unknown as {
			activeConv: {
				lastModel?: string;
				lastThinking?: string;
				lastPermissionMode?: string;
				messages: Array<Record<string, unknown>>;
			};
		};
		internal.activeConv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "Q1" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "A1" }], timestamp: 1001 },
		];
		internal.activeConv.lastModel = "claude-sonnet-4";
		internal.activeConv.lastThinking = "xhigh";
		internal.activeConv.lastPermissionMode = "acceptEdits";

		await session.forkSession("u-1", "before");

		expect(internal.activeConv.lastModel).toBe("claude-sonnet-4");
		expect(internal.activeConv.lastThinking).toBe("xhigh");
		expect(internal.activeConv.lastPermissionMode).toBe("acceptEdits");
	});

	it("driver.forkSession 返回空串时不设 driverSessionId 并标记 pendingContextRebuild", async () => {
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: false });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });
		const forkSession = vi.fn().mockResolvedValue("");
		(session as unknown as { driver: { forkSession: typeof forkSession } }).driver.forkSession = forkSession;

		const internal = session as unknown as {
			activeConv: {
				driverSessionId?: string;
				pendingContextRebuild?: boolean;
				messages: Array<Record<string, unknown>>;
			};
		};
		internal.activeConv.driverSessionId = "driver-sid-fork-src";
		internal.activeConv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "Q1" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "A1" }], timestamp: 1001 },
		];

		// 尾部分叉才会走驱动原生 fork
		await session.forkSession("a-1", "at");

		expect(forkSession).toHaveBeenCalledWith("driver-sid-fork-src");
		expect(internal.activeConv.driverSessionId).toBeUndefined();
		expect(internal.activeConv.pendingContextRebuild).toBe(true);
	});

	it("agy 原生回滚成功后刷新 transcript 指纹并抑制后台同步，避免旧尾部复活", async () => {
		const sid = `test-rb-fingerprint-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const brainDir = join(homedir(), ".gemini", "antigravity-cli", "brain", sid);
		const logsDir = join(brainDir, ".system_generated", "logs");
		mkdirSync(logsDir, { recursive: true });
		writeFileSync(join(logsDir, "transcript.jsonl"), '{"step_index":0}\n', "utf8");
		try {
			const revertToTurn = vi.fn().mockResolvedValue({ ok: true });
			const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: true, revertToTurn });
			cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

			const conv = (
				session as unknown as {
					activeConv: {
						id: string;
						isEphemeral?: boolean;
						driverSessionId?: string;
						agySyncedStep?: number;
						agyTranscriptFingerprint?: string;
						messages: unknown[];
					};
				}
			).activeConv;
			conv.isEphemeral = false;
			conv.driverSessionId = sid;
			conv.agySyncedStep = 12;
			conv.messages = [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "第一句" }], timestamp: 1000 },
				{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
				{ id: "u-2", role: "user", content: [{ type: "text", text: "第二句" }], timestamp: 2000 },
			];

			await session.rollbackSession("u-2");

			expect(conv.agySyncedStep).toBe(-1);
			expect(typeof conv.agyTranscriptFingerprint).toBe("string");
			const internal = session as unknown as {
				agyRollbackSyncSuppressed: Set<string>;
				syncAgyWakeupForConv: (c: unknown, cwd: string, force?: boolean) => boolean;
			};
			expect(internal.agyRollbackSyncSuppressed.has(conv.id)).toBe(true);
			// 抑制期内后台同步必须直接跳过，不能把磁盘上的旧尾部重新拉回界面
			expect(internal.syncAgyWakeupForConv(conv, testDataDir)).toBe(false);
			expect(conv.messages).toHaveLength(2);
		} finally {
			rmSync(brainDir, { recursive: true, force: true });
		}
	});

	it("非原生回滚解绑旧 driverSessionId 后标记 pendingContextRebuild 以便下一轮重建历史上下文", async () => {
		const { session, testAgentDir, testDataDir } = createTestSession({ agyNativeRollback: false });
		cleanups.push({ session, dirs: [testAgentDir, testDataDir] });

		const conv = (
			session as unknown as {
				activeConv: { driverSessionId?: string; pendingContextRebuild?: boolean; messages: unknown[] };
			}
		).activeConv;
		conv.driverSessionId = "driver-sid-non-native";
		conv.messages = [
			{ id: "u-1", role: "user", content: [{ type: "text", text: "第一轮" }], timestamp: 1000 },
			{ id: "a-1", role: "assistant", content: [{ type: "text", text: "第一轮回答" }], timestamp: 1001 },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "第二轮" }], timestamp: 2000 },
			{ id: "a-2", role: "assistant", content: [{ type: "text", text: "第二轮回答" }], timestamp: 2001 },
		];

		await session.rollbackSession("u-2");
		expect(conv.driverSessionId).toBeUndefined();
		expect(conv.messages).toHaveLength(2);
		expect(conv.pendingContextRebuild).toBe(true);

		// 回滚清空全部消息时不应触发上下文重建
		conv.driverSessionId = "driver-sid-empty";
		conv.pendingContextRebuild = false;
		await session.rollbackSession("u-1");
		expect(conv.driverSessionId).toBeUndefined();
		expect(conv.messages).toHaveLength(0);
		expect(conv.pendingContextRebuild).toBe(false);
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
			{
				step_index: 0,
				type: "USER_INPUT",
				created_at: "2026-11-25T14:00:00Z",
				content: "<USER_REQUEST>\n你是谁\n</USER_REQUEST>",
			},
			{ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-25T14:00:01Z" },
			{
				step_index: 2,
				type: "USER_INPUT",
				created_at: "2026-11-25T14:01:00Z",
				content: "<USER_REQUEST>\n旧消息A\n</USER_REQUEST>",
			},
			{
				step_index: 4,
				type: "USER_INPUT",
				created_at: "2026-11-25T14:02:00Z",
				content: "<USER_REQUEST>\n旧消息B\n</USER_REQUEST>",
			},
			// 回滚后重跑：step_index 2 被新分支重写，旧 step_index 4 应被清理
			{
				step_index: 2,
				type: "USER_INPUT",
				created_at: "2026-11-25T14:05:00Z",
				content: "<USER_REQUEST>\n新消息A\n</USER_REQUEST>",
			},
			{ step_index: 3, type: "PLANNER_RESPONSE", created_at: "2026-11-25T14:05:01Z" },
		];
		writeFileSync(join(logsDir, "transcript.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

		// 新消息A 位于 step_index 2 -> inclusive=false 应返回 1，inclusive=true 应返回 2
		expect(resolveRevertStepIndex(testSid, { messageId: "u-new", userTurnIndex: 1, messageText: "新消息A" })).toBe(1);
		expect(
			resolveRevertStepIndex(testSid, {
				messageId: "u-new",
				userTurnIndex: 1,
				messageText: "新消息A",
				inclusive: true,
			}),
		).toBe(2);
		// 旧消息B 已被新分支覆盖清理；目标尚未写入 transcript 时返回 "noop"（仅裁剪前端，无需底层回滚）
		expect(resolveRevertStepIndex(testSid, { messageId: "u-old", userTurnIndex: 2, messageText: "旧消息B" })).toBe(
			"noop",
		);
	});
});
