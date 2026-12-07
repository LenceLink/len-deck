import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpDriver, AgyDriver } from "../../server/universal/index.js";

const windows = process.platform === "win32";

describe.skipIf(windows)("AgyDriver.abort", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("先发 SIGINT，随后通过 stopPersistentProcess 的 SIGTERM → SIGKILL 兜底确保进程退出", async () => {
		vi.useFakeTimers();
		const driver = new AgyDriver(process.cwd());
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
		const end = vi.fn();
		const proc = {
			pid: 123456,
			exitCode: null,
			signalCode: null,
			killed: false,
			stdin: { destroyed: false, end },
			kill: vi.fn(),
		};
		(driver as unknown as { activeProcess: unknown }).activeProcess = proc;

		await driver.abort();

		expect(kill).toHaveBeenCalledWith(-123456, "SIGINT");
		expect(end).toHaveBeenCalled();
		expect((driver as unknown as { activeProcess: unknown }).activeProcess).toBeNull();

		// stopPersistentProcess 在 1.5s 后发 SIGTERM，再过 1.5s 若仍存活发 SIGKILL
		vi.advanceTimersByTime(1600);
		expect(kill).toHaveBeenCalledWith(-123456, "SIGTERM");

		vi.advanceTimersByTime(1600);
		expect(kill).toHaveBeenCalledWith(-123456, "SIGKILL");
	});

	it("即使进程组 SIGINT 失败回退 proc.kill 置 killed=true，仍会触发 SIGTERM/SIGKILL 兜底", async () => {
		vi.useFakeTimers();
		const driver = new AgyDriver(process.cwd());
		const kill = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("ESRCH");
		});
		const end = vi.fn();
		const proc = {
			pid: 234567,
			exitCode: null,
			signalCode: null,
			killed: false,
			stdin: { destroyed: false, end },
			kill: vi.fn(() => {
				proc.killed = true;
				return true;
			}),
		};
		(driver as unknown as { activeProcess: unknown }).activeProcess = proc;

		await driver.abort();

		expect(kill).toHaveBeenCalledWith(-234567, "SIGINT");
		expect(proc.kill).toHaveBeenCalledWith("SIGINT");
		expect(proc.killed).toBe(true);

		vi.advanceTimersByTime(1600);
		expect(proc.kill).toHaveBeenCalledWith("SIGTERM");

		vi.advanceTimersByTime(1600);
		expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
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
