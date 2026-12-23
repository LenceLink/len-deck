import { afterEach, describe, expect, it, vi } from "vitest";

const { runProcessMock } = vi.hoisted(() => ({ runProcessMock: vi.fn() }));
vi.mock("../../server/run-process.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../server/run-process.js")>()),
	runProcess: runProcessMock,
}));

import { AgyAcpDriver } from "../../server/universal/index.js";
import { buildAgyPrompt, execAgySlashCommand } from "../../server/universal/drivers/agy.js";
import type { PromptAttachment } from "../../server/protocol.js";

const windows = process.platform === "win32";

describe("buildAgyPrompt", () => {
	it("无附件或附件说明为空时原样返回提示词", () => {
		expect(buildAgyPrompt("hello")).toBe("hello");
		expect(buildAgyPrompt("hello", [])).toBe("hello");
		// describeCliAttachment 无法生成说明时不应拼出空的 [Attachments] 段
		expect(buildAgyPrompt("hello", [{ path: "" } as PromptAttachment])).toBe("hello");
	});

	it("有附件说明时追加 [Attachments] 段", () => {
		const attachments: PromptAttachment[] = [
			{ path: "/tmp/a.txt", uploadPath: "/tmp/a.txt", name: "a.txt" },
			{ path: "/tmp/b.md" },
		];
		const result = buildAgyPrompt("看下附件", attachments);
		expect(result.startsWith("看下附件\n\n[Attachments]\n")).toBe(true);
		expect(result).toContain('Attached file: "/tmp/a.txt" (a.txt)');
		expect(result).toContain('File reference: "/tmp/b.md"');
	});
});

describe("execAgySlashCommand", () => {
	afterEach(() => {
		runProcessMock.mockReset();
	});

	it("非 usage 命令返回 false 且不触发查询", async () => {
		const emitNotice = vi.fn();
		const handled = await execAgySlashCommand({ cwd: process.cwd() }, "goal", "", { emitNotice });
		expect(handled).toBe(false);
		expect(emitNotice).not.toHaveBeenCalled();
		expect(runProcessMock).not.toHaveBeenCalled();
	});

	it("usage 查询失败时返回 true 并发出 warning 提示", async () => {
		runProcessMock.mockResolvedValueOnce({
			stdout: "",
			stderr: "",
			code: null,
			spawnError: "agy not found",
		});
		const emitNotice = vi.fn();
		const emitUsageCard = vi.fn();
		const handled = await execAgySlashCommand({ cwd: process.cwd() }, "usage", "", {
			emitNotice,
			emitUsageCard,
		});
		expect(handled).toBe(true);
		expect(emitUsageCard).not.toHaveBeenCalled();
		expect(emitNotice).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("agy not found"),
			expect.stringContaining("agy not found"),
		);
	});

	it("usage 查询成功时优先发配额卡片", async () => {
		runProcessMock.mockResolvedValueOnce({
			stdout: JSON.stringify({
				status: "SUCCESS",
				command: {
					name: "usage",
					data: {
						groups: [
							{
								name: "Gemini Pro",
								buckets: [{ name: "Daily", remaining_fraction: 0.5, reset_time: "2026-01-01T00:00:00Z" }],
							},
						],
					},
				},
			}),
			stderr: "",
			code: 0,
		});
		const emitNotice = vi.fn();
		const emitUsageCard = vi.fn();
		const handled = await execAgySlashCommand({ cwd: process.cwd() }, "usage", "", {
			emitNotice,
			emitUsageCard,
		});
		expect(handled).toBe(true);
		expect(emitUsageCard).toHaveBeenCalledTimes(1);
		const card = emitUsageCard.mock.calls[0][0] as { text: string; usageData?: unknown; fetchedAt?: number };
		expect(card.text).toContain("Gemini Pro");
		expect(card.usageData).toBeTruthy();
		expect(typeof card.fetchedAt).toBe("number");
	});
});

describe.skipIf(windows)("AgyAcpDriver.abort", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("活跃回合调用 abort 发送 session/cancel 通知、停止连接并清理常驻槽位", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const d = driver as any;
		let alive = true;
		const cancel = vi.fn(async () => {});
		const stop = vi.fn(async () => {});
		const settleRequests = vi.fn(async () => {});
		const connection = {
			pid: 345678,
			pendingRequestCount: 1,
			isAlive: () => alive,
			cancel,
			stop,
			settleRequests,
		};
		let resolveDone!: () => void;
		const done = new Promise<void>((res) => {
			resolveDone = res;
		});
		d.slot.attachPersistent({
			connection,
			initResult: {},
			cwd: process.cwd(),
			launchKey: "test-abort",
			mcpKey: "[]",
			loadedSessionId: "sid-1",
			hasBoundSession: true,
			idleTimer: null,
			onUpdate: () => {},
			onRequest: async () => ({}),
		});
		const run = {
			connection,
			sessionId: "sid-1",
			sink: {
				onTextDelta: () => {},
				onThinkingDelta: () => {},
				onToolStart: () => {},
				onToolEnd: () => {},
				onTurnComplete: () => {},
				onError: () => {},
			},
			done,
			cancelled: false,
			pendingApprovals: new Map(),
		};
		d.active = run;
		stop.mockImplementation(async () => {
			alive = false;
			resolveDone();
		});

		await driver.abort();

		expect(run.cancelled).toBe(true);
		expect(cancel).toHaveBeenCalledWith("sid-1", "notification");
		expect(stop).toHaveBeenCalledTimes(1);
		expect(driver.hasLiveProcess()).toBe(false);
	});

	it("初始化/建会话准备阶段点停止会标记 startAbortRequested，不遗留挂起启动", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const d = driver as any;
		d.starting = true;
		d.startAbortRequested = false;

		await driver.abort();

		expect(d.startAbortRequested).toBe(true);
		expect(driver.hasLiveProcess()).toBe(false);
	});
});
