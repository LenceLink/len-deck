import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskRecoveryManager } from "../../server/device-center/task-recovery.js";
import { MultiEngineBroker } from "../../server/multi-engine.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) {
		const dir = dirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

describe("phase1 concurrency regressions", () => {
	it("TaskRecoveryManager serializes concurrent recordTaskStart without losing leases", async () => {
		const dir = makeTempDir("lendeck-phase1-tr-");
		const mgr = new TaskRecoveryManager({
			deviceId: "dev-1",
			hubUrl: "http://127.0.0.1:9999",
			dataDir: dir,
		});

		await Promise.all([
			mgr.recordTaskStart({
				taskId: "task-a",
				attemptId: "att-1",
				botId: "bot-1",
				roomId: "room-1",
				leaseToken: "tok-a",
				leaseGeneration: 1,
				deviceId: "dev-1",
			}),
			mgr.recordTaskStart({
				taskId: "task-b",
				attemptId: "att-1",
				botId: "bot-2",
				roomId: "room-1",
				leaseToken: "tok-b",
				leaseGeneration: 1,
				deviceId: "dev-1",
			}),
		]);
		await mgr.flush();

		const statePath = join(dir, "task-recovery-state.json");
		const parsed = JSON.parse(readFileSync(statePath, "utf8")) as {
			activeLeases: Array<{ taskId: string }>;
		};
		const ids = parsed.activeLeases.map((l) => l.taskId).sort();
		expect(ids).toEqual(["task-a", "task-b"]);
	});

	it("MultiEngineBroker.ensureAttached clears cached entry on reject so retries succeed", async () => {
		let attempts = 0;
		const fakeCs = { id: "cs-1" } as any;
		const fakeService = {
			attach: vi.fn(() => {
				attempts++;
				if (attempts === 1) return Promise.reject(new Error("transient attach failure"));
				return Promise.resolve(fakeCs);
			}),
			detach: vi.fn(),
		} as any;

		const mes = new MultiEngineBroker({
			clientId: "client-1",
			initialEngine: "pi",
			ensureEngine: () => fakeService,
			send: () => {},
		} as any);

		await expect(mes.ensureAttached("pi")).rejects.toThrow("transient attach failure");
		const recovered = await mes.ensureAttached("pi");
		expect(recovered).toBe(fakeCs);
		expect(attempts).toBe(2);
	});
});
