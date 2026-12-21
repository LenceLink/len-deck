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

	it("活跃回合先发 session/cancel，2s 后 RPC 仍挂起则停进程并走 SIGTERM → SIGKILL 兜底", async () => {
		vi.useFakeTimers();
		const driver = new AgyAcpDriver(process.cwd());
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
		const written: string[] = [];
		const end = vi.fn();
		const proc = {
			pid: 345678,
			exitCode: null,
			signalCode: null,
			killed: false,
			stdin: {
				destroyed: false,
				writable: true,
				write: vi.fn((chunk: string) => {
					written.push(chunk);
					return true;
				}),
				end,
			},
			kill: vi.fn(),
		};
		const rejectRpc = vi.fn();
		const turnResolve = vi.fn();
		const internal = driver as unknown as {
			activeProcess: unknown;
			mainTurnSessionId: string | null;
			activeTurns: Map<string, unknown>;
			pendingRpcs: Map<number, { resolve: () => void; reject: (err: Error) => void }>;
		};
		internal.activeProcess = proc;
		internal.mainTurnSessionId = "sid-1";
		internal.activeTurns.set("sid-1", {
			sessionId: "sid-1",
			aborted: false,
			promptRpcId: 42,
			resolve: turnResolve,
		});
		internal.pendingRpcs.set(42, { resolve: vi.fn(), reject: rejectRpc });

		await driver.abort();

		expect(
			written.some((line) => line.includes('"method":"session/cancel"') && line.includes('"sessionId":"sid-1"')),
		).toBe(true);
		expect(turnResolve).toHaveBeenCalled();
		expect(internal.activeProcess).toBe(proc);

		// 2s 后被取消的 prompt RPC 仍挂起，强制重建进程
		vi.advanceTimersByTime(2100);
		expect(internal.activeProcess).toBeNull();
		expect(end).toHaveBeenCalled();
		expect(rejectRpc).toHaveBeenCalled();

		// 再过 1.5s 发 SIGTERM，再过 1.5s 发 SIGKILL
		vi.advanceTimersByTime(1600);
		expect(kill).toHaveBeenCalledWith(-345678, "SIGTERM");

		vi.advanceTimersByTime(1600);
		expect(kill).toHaveBeenCalledWith(-345678, "SIGKILL");
	});

	it("初始化/建会话准备阶段点停止会立即清理挂起进程与 RPC", async () => {
		vi.useFakeTimers();
		const driver = new AgyAcpDriver(process.cwd());
		const end = vi.fn();
		const rejectRpc = vi.fn();
		const proc = {
			pid: 456789,
			exitCode: null,
			signalCode: null,
			killed: false,
			stdin: { destroyed: false, writable: true, write: vi.fn(), end },
			kill: vi.fn(),
		};
		const internal = driver as unknown as {
			activeProcess: unknown;
			pendingRpcs: Map<number, { resolve: () => void; reject: (err: Error) => void }>;
		};
		internal.activeProcess = proc;
		internal.pendingRpcs.set(7, { resolve: vi.fn(), reject: rejectRpc });

		await driver.abort();

		expect(internal.activeProcess).toBeNull();
		expect(end).toHaveBeenCalled();
		expect(rejectRpc).toHaveBeenCalled();
	});
});
