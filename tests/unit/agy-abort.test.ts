import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyDriver } from "../../server/universal/index.js";

const windows = process.platform === "win32";

describe.skipIf(windows)("AgyDriver.abort", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("先发 SIGINT，随后通过 stopPersistentProcess 的 SIGTERM 兜底确保进程退出", async () => {
		vi.useFakeTimers();
		const driver = new AgyDriver(process.cwd());
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
		const end = vi.fn();
		const proc = {
			pid: 123456,
			exitCode: null,
			killed: false,
			stdin: { destroyed: false, end },
			kill: vi.fn(),
		};
		(driver as unknown as { activeProcess: unknown }).activeProcess = proc;

		await driver.abort();

		expect(kill).toHaveBeenCalledWith(-123456, "SIGINT");
		expect(end).toHaveBeenCalled();
		expect((driver as unknown as { activeProcess: unknown }).activeProcess).toBeNull();

		// stopPersistentProcess 在 1.5s 后对仍存活的进程发 SIGTERM
		vi.advanceTimersByTime(1600);
		expect(kill).toHaveBeenCalledWith(-123456, "SIGTERM");
	});
});
